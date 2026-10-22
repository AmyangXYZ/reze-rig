"use client"

import { Engine, Model, Vec3 } from "reze-engine"
import { useCallback, useEffect, useRef, useState } from "react"
import Loading from "@/components/loading"
import { FBXLoader } from "@/lib/fbx"
import {
  buildBindReferenceFromClip,
  createSourcePreview,
  measureTargetPositions,
  pickMotionClip,
  retargetClips,
  type SourcePreview,
} from "@/lib/retarget"
import { SourceInset } from "@/components/source-inset"
import type { AnimationClip, BoneRestPose } from "@/lib/fbx"
import { downloadArrayBuffer, toEngineClip } from "@/lib/engine-clip"
import { AnimPlayer } from "@/components/anim-player"
import { Button } from "@/components/ui/button"
import Link from "next/link"
import Image from "next/image"
import type { MaterialPresetMap } from "reze-engine"

const DEFAULT_MODEL_KEY = "thoth"

// Whether this build ships the demo model and dance (absent = on). Set
// NEXT_PUBLIC_USE_DEFAULT_ASSETS=false to boot empty; parsed leniently, same
// convention as reze-design. Read at build time (NEXT_PUBLIC_ inlines it).
const NO = ["false", "0", "off", "no"]
const USE_DEFAULT_ASSETS = !NO.includes((process.env.NEXT_PUBLIC_USE_DEFAULT_ASSETS ?? "").trim().toLowerCase())

/**
 * Where the demo model, the bind reference and the prebaked dance come from.
 *
 * A deployed build reads them from R2, whose egress is free, so the ~9MB a
 * visitor downloads never touches the deployment's transfer budget. `next dev`
 * reads the same files out of `public/`, which keeps a checkout self-contained:
 * editing a texture and reloading works without a round trip through a bucket,
 * and the demo still runs on a plane.
 *
 * Keys there are versioned by path, which is what lets them carry a one-year
 * immutable cache header: rename, never overwrite in place.
 */
const ASSETS = process.env.NODE_ENV === "production" ? "https://assets.reze.one/demo/reze-rig" : ""

/** reze-design's demo grouping for this model, material for material. The
 *  engine's built-in graphs are reze-design's AG set, so the same groups wear
 *  the same shaders. */
const REZE_STYLE_OVERRIDES: MaterialPresetMap = {
  body: ["skin"],
  cloth_smooth: ["shirt", "shorts", "ribbon", "bozi", "cloth01", "cloth01.001"],
  cloth_rough: ["Rubber", "Leather"],
  stockings: ["socks"],
  hair: ["头发"],
  face: ["face01", "唇", "齿", "口腔", "舌"],
  eye: ["目白", "瞳1", "瞳2", "eyebrow", "eyelash", "eyelash_crease"],
}

/** sRGB hex → linear light, as reze-design hands colours to the engine. */
function linearHex(hex: string): Vec3 {
  const n = parseInt(hex.slice(1), 16)
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
  return new Vec3(lin(((n >> 16) & 0xff) / 255), lin(((n >> 8) & 0xff) / 255), lin((n & 0xff) / 255))
}

/** sRGB hex → display-space Vec3, which is what the background takes. */
function srgbHex(hex: string): Vec3 {
  const n = parseInt(hex.slice(1), 16)
  return new Vec3(((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255)
}

/** reze-design's light from azimuth/elevation in degrees. */
function sunDirection(azimuth: number, elevation: number): Vec3 {
  const az = (azimuth * Math.PI) / 180
  const el = (elevation * Math.PI) / 180
  return new Vec3(-Math.cos(el) * Math.sin(az), -Math.sin(el), -Math.cos(el) * Math.cos(az))
}

/** reze-design's demo scene without its background effects. The view
 *  transform, grade and physics there are the engine's defaults. */
const SCENE = {
  background: srgbHex("#f3e8ff"),
  // 160 units square, fading out radially from a fifth of the way to its edge.
  ground: {
    diffuseColor: linearHex("#ed6aff"),
    gridLineColor: linearHex("#fafaf9"),
    gridLineOpacity: 0.4,
    opacity: 0.48,
    width: 160,
    height: 160,
    fadeStart: 16,
    fadeEnd: 80,
  },
  world: { color: linearHex("#ed6aff"), strength: 0.66 },
  sun: { color: linearHex("#ffffff"), strength: 0.64, direction: sunDirection(205, 21) },
  sunSoftness: 0.15,
  bloom: { color: linearHex("#ffc9c9") },
  // The orbit centre rides センター, so a travelling motion stays in frame;
  // `followOffset` is measured from that bone.
  camera: { distance: 33, alpha: Math.PI, beta: Math.PI / 2.5, fov: Math.PI / 4, followOffset: new Vec3(0, 3, 0) },
}

function followModel(engine: Engine, model: Model): void {
  engine.setCameraFollow(model, "センター", SCENE.camera.followOffset, 0.15)
}

export default function Home() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const engineRef = useRef<Engine | null>(null)
  const modelRef = useRef<Model | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const modelInputRef = useRef<HTMLInputElement>(null)
  const ueBindRefRef = useRef<Map<string, BoneRestPose> | null>(null)
  /** A T-pose file the user dropped: some packs ship the bind separately
   *  because their motion files carry frame 0 as the rest pose. */
  const userBindRefRef = useRef<Map<string, BoneRestPose> | null>(null)
  /** Target model's bind-pose bone positions, re-measured on every model swap. */
  const targetPositionsRef = useRef<Record<string, [number, number, number]> | null>(null)
  /** Engine registry key of the currently loaded model (for removeModel on swap). */
  const currentModelKeyRef = useRef(DEFAULT_MODEL_KEY)
  /** Last parsed source clips — re-retargeted when the target model changes. */
  const lastSourceRef = useRef<{ clips: AnimationClip[]; fileName?: string } | null>(null)
  const [engineError, setEngineError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [converting, setConverting] = useState(false)
  const [clipLoaded, setClipLoaded] = useState(false)
  const [vmdFileName, setVmdFileName] = useState<string | null>(null)
  /** Ground-truth view of the parsed source skeleton, for the inset panel. */
  const [sourcePreview, setSourcePreview] = useState<SourcePreview | null>(null)
  /** Strip horizontal root motion (Mixamo's "In Place"). */
  const [inPlace, setInPlace] = useState(false)
  const inPlaceRef = useRef(inPlace)
  /** Drive the legs through the model's IK chains and sit it on the floor, or
   *  reproduce the source's own joint angles wherever they land. */
  const [footIK, setFootIK] = useState(false)
  const footIKRef = useRef(footIK)
  /** Draw the target model's rig over it — what the retarget actually produced. */
  const [showSkeleton, setShowSkeleton] = useState(false)
  const showSkeletonRef = useRef(showSkeleton)
  /** Zip contained several PMX files — user picks which one to load. */
  const [modelPick, setModelPick] = useState<{ files: File[]; paths: string[] } | null>(null)

  /** Point the rig overlay at whichever model is loaded now, or take it away.
   *  Re-applied on model swap: the overlay is bound to a registry key, and a
   *  swap mints a new one. */
  const applyBoneOverlay = useCallback((on: boolean) => {
    showSkeletonRef.current = on
    engineRef.current?.setBoneOverlay(on ? currentModelKeyRef.current : null)
  }, [])

  /** Retarget parsed clips to the CURRENT model and start playback. */
  const convertAndPlay = useCallback(async (rawClips: AnimationClip[], fileName?: string) => {
    const engine = engineRef.current
    const model = modelRef.current
    if (!engine || !model) return

    // Files can carry a bind clip beside the motion (Character Creator ships
    // "0_T-Pose" first) — convert the one that actually animates.
    const sourceClip = pickMotionClip(rawClips)
    if (!sourceClip) return

    const mmdClips = retargetClips([sourceClip], {
      // Offer both: the bundled UE bind and whatever T-pose was dropped. Only
      // the one built from this clip's own rig is used.
      bindReference: [userBindRefRef.current, ueBindRefRef.current].filter((r) => r !== null),
      targetPositions: targetPositionsRef.current,
      inPlace: inPlaceRef.current,
      // On, the legs run through this model's IK chains and the body rises until
      // the lower foot clears the floor. Off, the source's joint angles are
      // reproduced exactly and the feet land wherever the proportions put them,
      // which for a target built unlike the source can be through the ground.
      footIK: footIKRef.current,
    })
    if (mmdClips.length === 0) return

    const clip = mmdClips[0]
    model.loadClip("default", toEngineClip(clip))
    model.show("default")
    engine.resetPhysics()
    model.play()

    setVmdFileName(fileName || clip.name + ".vmd")
    setClipLoaded(true)
    setSourcePreview(
      createSourcePreview(sourceClip, {
        bindReference: [userBindRefRef.current, ueBindRefRef.current].filter((r) => r !== null),
        targetPositions: targetPositionsRef.current,
      }),
    )
  }, [])

  const loadFBXAndPlay = useCallback(async (fbxUrl: string, fileName?: string) => {
    setConverting(true)
    try {
      const fbxLoader = new FBXLoader()
      const isJson =
        (fileName?.toLowerCase().endsWith(".json") ?? false) ||
        fbxUrl.split("?")[0].toLowerCase().endsWith(".json")
      const rawClips = isJson
        ? await fbxLoader.loadJsonAsync(fbxUrl)
        : await fbxLoader.loadAsync(fbxUrl)

      // A file with no motion in it is a bind pose, not a clip to convert:
      // keep it as this rig's reference and re-convert whatever is loaded.
      // Packs whose motions carry frame 0 as their rest pose ship it this way.
      const motion = pickMotionClip(rawClips)
      const still = !motion || motion.tracks.every((t) => t.times.length <= 1)
      if (still && motion) {
        userBindRefRef.current = buildBindReferenceFromClip(motion)
        const previous = lastSourceRef.current
        if (previous) await convertAndPlay(previous.clips, previous.fileName)
        return
      }

      lastSourceRef.current = { clips: rawClips, fileName }
      await convertAndPlay(rawClips, fileName)
    } catch (error) {
      console.error("Error loading FBX:", error)
      setEngineError(error instanceof Error ? error.message : "Conversion error")
    } finally {
      setConverting(false)
    }
  }, [convertAndPlay])

  /** Swap the target model, re-measure it, and re-retarget the current motion. */
  const loadModelFromFiles = useCallback(async (files: File[], pmxFile: File) => {
    const engine = engineRef.current
    if (!engine) return
    setConverting(true)
    try {
      const key = `u_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`
      try {
        engine.removeModel(currentModelKeyRef.current)
      } catch {
        /* stale key */
      }
      const model = await engine.loadModel(key, { files, pmxFile })
      modelRef.current = model
      currentModelKeyRef.current = key
      followModel(engine, model)
      await engine.autoStyleGroups(key)
      await new Promise((r) => requestAnimationFrame(r))
      targetPositionsRef.current = measureTargetPositions((n) => model.getBoneWorldPosition(n))
      applyBoneOverlay(showSkeletonRef.current)
      const src = lastSourceRef.current
      if (src) await convertAndPlay(src.clips, src.fileName)
    } catch (e) {
      console.error("Model load failed:", e)
      window.alert(e instanceof Error ? e.message : String(e))
    } finally {
      setConverting(false)
    }
  }, [convertAndPlay, applyBoneOverlay])

  const handleModelFolder = useCallback(async (files: File[]) => {
    try {
      const pmxs = files.filter((f) => f.name.toLowerCase().endsWith(".pmx"))
      if (pmxs.length === 0) {
        window.alert("No .pmx file found in this folder.")
        return
      }
      if (pmxs.length === 1) {
        await loadModelFromFiles(files, pmxs[0])
      } else {
        setModelPick({ files, paths: pmxs.map((f) => f.name).sort((a, b) => a.localeCompare(b)) })
      }
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e))
    }
  }, [loadModelFromFiles])

  const initEngine = useCallback(async () => {
    if (canvasRef.current) {
      try {
        const engine = new Engine(canvasRef.current, {
          world: SCENE.world,
          sun: SCENE.sun,
          bloom: SCENE.bloom,
          background: SCENE.background,
          camera: { distance: SCENE.camera.distance, fov: SCENE.camera.fov },
        })
        engineRef.current = engine
        await engine.init()
        engine.setCameraAlpha(SCENE.camera.alpha)
        engine.setCameraBeta(SCENE.camera.beta)
        // Stage first — ground and render loop up before model bytes arrive,
        // so the page opens on the scene instead of a blocked load.
        engine.addGround({
          ...SCENE.ground,
          shadowSoftness: SCENE.sunSoftness,
        })
        // IK stays ON: the exported VMD carries per-chain IK-disable frames and
        // engine 0.27 honors them. Physics on too — seeks call resetPhysics so
        // scrubbing can't explode the cloth.
        setLoading(false)
        engine.runRenderLoop()
        engine.setOutlineEnabled(true)
        engine.setOutlineWidth(1)
        if (USE_DEFAULT_ASSETS) {
          const model = await engine.loadModel(
            DEFAULT_MODEL_KEY,
            "https://assets.reze.one/demo/reze/reze.pmx"
          )
          // Hidden until styled — the reveal wears the intended look.
          engine.setModelTransform(DEFAULT_MODEL_KEY, { visible: false })
          modelRef.current = model
          followModel(engine, model)
          await engine.autoStyleGroups(DEFAULT_MODEL_KEY, REZE_STYLE_OVERRIDES)
          engine.setModelTransform(DEFAULT_MODEL_KEY, { visible: true })
        }

        // Measure the model's bind-pose bone positions (drives segment alignment
        // and auto translation scale). Needs a settled frame, before any clip plays.
        // Without default assets there is no model yet; uploads re-measure themselves.
        if (modelRef.current) {
          await new Promise((r) => requestAnimationFrame(r))
          const model = modelRef.current
          targetPositionsRef.current = measureTargetPositions((n) => model.getBoneWorldPosition(n))
        }

        // Pre-load Idle.fbx as the canonical bind reference for UE-Mannequin / Unity
        // Humanoid clips. Some Unity per-pose exports (Run_Lfoot, Run_Stop_*) stash the
        // first animation frame as the rest pose; the retarget needs an actual bind to
        // subtract against.
        try {
          const refLoader = new FBXLoader()
          const refClips = await refLoader.loadAsync(`${ASSETS}/fbx/Idle.fbx`)
          if (refClips[0]) ueBindRefRef.current = buildBindReferenceFromClip(refClips[0])
        } catch (e) {
          console.warn("Failed to load UE bind reference (Idle.fbx):", e)
        }

        // Demo motion, prebaked from its Character Creator FBX
        // (scripts/prebake-clip.ts): same clip through the same conversion
        // path, 9.7MB and 1.8s of parsing lighter.
        if (USE_DEFAULT_ASSETS) await loadFBXAndPlay(`${ASSETS}/fbx/dance-graceful.json`, "dance-graceful.vmd")

        setEngineError(null)
      } catch (error) {
        setEngineError(error instanceof Error ? error.message : "Unknown error")
      }
    }
  }, [loadFBXAndPlay])

  const handleFBXUpload = useCallback(async (file: File) => {
    const blobUrl = URL.createObjectURL(file)
    try {
      await loadFBXAndPlay(blobUrl, file.name.replace(/\.fbx$/i, '.vmd'))
    } finally {
      URL.revokeObjectURL(blobUrl)
    }
  }, [loadFBXAndPlay])

  const handleFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file && /\.(fbx|json)$/i.test(file.name)) {
      handleFBXUpload(file)
    }
    // Reset input so same file can be selected again
    e.target.value = ''
  }, [handleFBXUpload])

  const handleUploadClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  useEffect(() => {
    applyBoneOverlay(showSkeleton)
  }, [showSkeleton, applyBoneOverlay])

  useEffect(() => {
    void (async () => {
      initEngine()
    })()

    return () => {
      if (engineRef.current) {
        engineRef.current.dispose()
      }
    }
  }, [initEngine])

  return (
    <div className="fixed inset-0 w-full h-full overflow-hidden touch-none">
      <header className="absolute top-0 left-0 right-0 px-4 md:px-6 py-2 flex items-center gap-2 z-50 w-full select-none flex flex-row justify-between">
        <div className="flex items-center gap-8">
          <Link href="/">
            <h1
              className="text-2xl font-light tracking-[0.2em] md:tracking-[0.3em] text-teal-950 uppercase letter-spacing-wider"
              style={{
                textShadow: "0 1px 8px rgba(255, 255, 255, 0.35)",
                fontFamily: "var(--font-geist-sans)",
                fontWeight: 400,
              }}
            >
              REZE RIG
            </h1>
          </Link>
          {/* The rest of the family */}
          <nav className="hidden items-center gap-5 text-base font-medium text-black sm:flex">
            {[
              ["Engine", "https://reze.one"],
              ["Design", "https://reze.design"],
              ["Studio", "https://reze.studio"],
            ].map(([label, href]) => (
              <Link
                key={label}
                href={href}
                target="_blank"
                className="underline underline-offset-4 transition-colors hover:text-blue-400"
              >
                {label}
              </Link>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          {/* Target model swap (PMX folder) — separate from the motion in/out pair */}
          <input
            ref={modelInputRef}
            type="file"
            webkitdirectory=""
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              if (files.length > 0) void handleModelFolder(files)
              e.target.value = ""
            }}
            className="hidden"
          />
          <Button
            size="sm"
            onClick={() => modelInputRef.current?.click()}
            disabled={loading || converting}
            className="border border-white/10 bg-zinc-950/70 text-white backdrop-blur-xs hover:bg-zinc-900"
          >
            Upload Model
          </Button>

          {/* Motion in → VMD out, as one group */}
          <input
            ref={fileInputRef}
            type="file"
            accept=".fbx"
            onChange={handleFileChange}
            className="hidden"
          />
          <div className="flex items-center overflow-hidden rounded-md border border-white/15">
            <Button
              onClick={handleUploadClick}
              disabled={loading || converting}
              size="sm"
              className="rounded-none"
            >
              {converting ? "Converting..." : "Upload FBX"}
            </Button>
            <div className="h-6 w-px bg-white/15" />
            <Button
              size="sm"
              className="rounded-none bg-black hover:bg-black/80 text-white"
              onClick={() => {
                const buf = modelRef.current?.exportVmd("default")
                if (buf && vmdFileName) downloadArrayBuffer(buf, vmdFileName)
              }}
              disabled={loading || converting || !clipLoaded || !vmdFileName}
            >
              Download VMD
            </Button>
          </div>

          {/* GitHub Link */}
          <Button variant="outline" size="icon" asChild className="hover:bg-black hover:text-white rounded-full bg-black! size-7">
            <Link href="https://github.com/AmyangXYZ/reze-rig" target="_blank">
              <Image src="/github-mark-white.svg" alt="GitHub" width={17} height={17} />
            </Link>
          </Button>
        </div>
      </header>


      {engineError && (
        <div className="absolute inset-0 w-full h-full flex items-center justify-center text-white p-6 z-50 text-lg font-medium">
          Engine Error: {engineError}
        </div>
      )}
      {loading && !engineError && <Loading loading={loading} />}

      <canvas ref={canvasRef} className="absolute inset-0 w-full h-full touch-none z-1 bg-[#f3e8ff]" />

      {/* Transport (wrapper spans the width — let clicks pass through to what's under it) */}
      {!loading && !engineError && (
        <div className="pointer-events-none absolute bottom-4 left-4 right-4 z-50 flex justify-center">
          <div className="pointer-events-auto">
            <AnimPlayer engineRef={engineRef} modelRef={modelRef} hasClip={clipLoaded} />
          </div>
        </div>
      )}

      {/* Source skeleton inset (ground truth + conversion report) */}
      {!loading && !engineError && sourcePreview && (
        <div className="absolute left-4 top-16 z-40">
          <SourceInset preview={sourcePreview} modelRef={modelRef} />
        </div>
      )}

      {/* Conversion options — right edge, vertically centered */}
      {!loading && !engineError && (
        <div className="absolute right-4 top-1/2 z-40 flex -translate-y-1/2 flex-col gap-2">
          {/* Mixamo-style "In Place": strip horizontal root motion, keep vertical */}
          <Button
            size="sm"
            className={
              inPlace
                ? "border border-blue-400/40 bg-blue-500 text-white hover:bg-blue-400"
                : "border border-white/10 bg-zinc-950/40 text-white/80 backdrop-blur-xs hover:bg-zinc-900"
            }
            onClick={() => {
              const next = !inPlace
              setInPlace(next)
              inPlaceRef.current = next
              const src = lastSourceRef.current
              if (src) void convertAndPlay(src.clips, src.fileName)
            }}
            disabled={converting}
            title="Strip horizontal root motion; jumps and crouches keep their height"
          >
            In Place
          </Button>

          {/* IK: land on this model's floor, vs the source's own angles */}
          <Button
            size="sm"
            className={
              footIK
                ? "border border-blue-400/40 bg-blue-500 text-white hover:bg-blue-400"
                : "border border-white/10 bg-zinc-950/40 text-white/80 backdrop-blur-xs hover:bg-zinc-900"
            }
            onClick={() => {
              const next = !footIK
              setFootIK(next)
              footIKRef.current = next
              const src = lastSourceRef.current
              if (src) void convertAndPlay(src.clips, src.fileName)
            }}
            disabled={converting}
            title="On: drive the legs through the model's IK chains and sit it on the floor. Off: keep the source's own joint angles"
          >
            IK
          </Button>

          {/* The rig the retarget actually produced, drawn over the model */}
          <Button
            size="sm"
            className={
              showSkeleton
                ? "border border-blue-400/40 bg-blue-500 text-white hover:bg-blue-400"
                : "border border-white/10 bg-zinc-950/40 text-white/80 backdrop-blur-xs hover:bg-zinc-900"
            }
            onClick={() => setShowSkeleton(!showSkeleton)}
            title="Draw the model's rig over it"
          >
            Skeleton
          </Button>
        </div>
      )}

      {/* Multiple PMX in the uploaded zip — pick one */}
      {modelPick && (
        <div
          className="absolute inset-0 z-[70] flex items-center justify-center bg-black/70"
          onClick={() => setModelPick(null)}
        >
          <div
            className="w-[min(28rem,90vw)] rounded-xl border border-white/10 bg-zinc-950/90 p-4 backdrop-blur-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 text-sm text-white/80">This zip contains several PMX files — choose one:</div>
            <div className="max-h-[50vh] space-y-1 overflow-y-auto">
              {modelPick.paths.map((p) => (
                <button
                  key={p}
                  className="block w-full truncate rounded px-3 py-2 text-left text-sm text-white/70 hover:bg-white/10 hover:text-white"
                  onClick={() => {
                    const f = modelPick.files.find((x) => x.name === p)
                    setModelPick(null)
                    if (f) void loadModelFromFiles(modelPick.files, f)
                  }}
                >
                  {p}
                </button>
              ))}
            </div>
            <div className="mt-3 text-right">
              <Button size="sm" variant="ghost" onClick={() => setModelPick(null)}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}
