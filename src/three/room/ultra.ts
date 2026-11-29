import * as THREE from 'three'
import { CubeRenderTarget, NodeUpdateType, PMREMGenerator, RenderPipeline, WebGPURenderer } from 'three/webgpu'
import {
  colorToDirection, diffuseColor, directionToColor, float, luminance, materialReference, metalness, mix, mrt, normalView, output, pass, renderOutput, roughness, rtt, sample, uniform, velocity, vec4,
} from 'three/tsl'
import { ssgi } from 'three/addons/tsl/display/SSGINode.js'
import { ssr } from 'three/addons/tsl/display/SSRNode.js'
import { ao as gtao } from 'three/addons/tsl/display/GTAONode.js'
import { bloom } from 'three/addons/tsl/display/BloomNode.js'
import { taau } from 'three/addons/tsl/display/TAAUNode.js'
import { traa } from 'three/addons/tsl/display/TRAANode.js'
import { fsr1 } from 'three/addons/tsl/display/FSR1Node.js'
import { nodeMaterials } from './nodes'
import type { UltraBackend, UltraFrame } from './gpu'

// The Ultra tier's backend: a WebGPURenderer and a post pipeline of TSL nodes. Everything WebGPU lives in this
// file (and nodes.ts), which the Studio imports lazily, so Balanced and High visitors never download it.
//
// The pipeline, in the order a frame runs:
//   1. The scene is drawn once at ~70% of the output size into several buffers (colour, normal, depth, motion,
//      albedo, and a packed "material" buffer with metalness, roughness and an unlit flag).
//   2. GTAO (ambient occlusion), SSGI (one bounce of light) and SSR (reflections) run from those buffers, at half
//      the output size, and are composited onto the colour in linear light.
//   3. TAAU (temporal upscaling) rebuilds a full-size, anti-aliased image from the jittered frames: the "upscaling"
//      step; a light sharpen (FSR 1's RCAS) follows it.
//   4. A mild bloom, then AgX tone mapping and the sRGB encode, except where the unlit flag says a material
//      (screens, lamps, the sky) draws its final colours itself, as it does in the WebGL path.

/* eslint-disable @typescript-eslint/no-explicit-any */

/** FSR 1 RCAS sharpness: 0 is the strongest, 2 is none. */
const SHARP = 1.2

export async function createUltra(canvas: HTMLCanvasElement): Promise<UltraBackend | null> {
  if (!('gpu' in navigator)) return null
  // Ask for the discrete GPU (a hint: Chrome on Windows may still hand over the integrated one).
  const adapterOptions = { powerPreference: 'high-performance' as const }
  const gpuAdapter = await (navigator as any).gpu.requestAdapter(adapterOptions).catch(() => null)
  if (!gpuAdapter) return null
  // The scene pass writes five buffers (colour, motion, normal, albedo, material): 40 bytes per pixel, and the
  // default limit is 32. Desktop GPUs allow 128; if this one does not, Ultra is not for it.
  const BYTES = 40
  if ((gpuAdapter.limits?.maxColorAttachmentBytesPerSample ?? 0) < BYTES) return null

  const renderer = new WebGPURenderer({ canvas, antialias: false, ...adapterOptions, requiredLimits: { maxColorAttachmentBytesPerSample: BYTES } } as any)
  try {
    await Promise.race([renderer.init(), new Promise((_, reject) => setTimeout(() => reject(new Error('WebGPU init timed out')), 10000))])
  } catch (e) {
    console.warn('Studio Ultra: WebGPU could not start', e)
    renderer.dispose()
    return null
  }
  // Without WebGPU underneath, WebGPURenderer quietly runs on WebGL2: not what Ultra is for.
  if ((renderer as any).backend?.isWebGPUBackend !== true) {
    console.warn('Studio Ultra: the browser fell back to WebGL2')
    renderer.dispose()
    return null
  }

  const info = (renderer as any).backend?.adapter?.info
  const adapter = info ? [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') : 'WebGPU'

  const environment: UltraBackend['environment'] = (scene) => {
    const pmrem = new PMREMGenerator(renderer)
    const target = pmrem.fromScene(scene, 0.04)
    pmrem.dispose()
    return { texture: target.texture, dispose: () => target.dispose() }
  }

  const reflection: UltraBackend['reflection'] = (size) => {
    const target = new CubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter })
    const camera = new THREE.CubeCamera(0.05, 100, target as any)
    return { texture: target.texture, camera, update: (scene) => camera.update(renderer as any, scene), dispose: () => target.dispose() }
  }

  // Defaults for the two flags the scene pass reads per material (markMaterials sets the real ones), so a material
  // made after the last mark still reads a number.
  Object.assign(THREE.Material.prototype, { userUnlit: 0, userOpaque: 1 })

  const frame: UltraBackend['frame'] = (scene, camera) => {
    // ---- 1. the scene pass ----
    const scenePass: any = pass(scene, camera)
    scenePass.setMRT(
      mrt({
        output,
        velocity,
        normal: directionToColor(normalView),
        albedo: vec4(diffuseColor.rgb, 1),
        // metalness, roughness, 1 for materials that skip tone mapping, and 1 for opaque ones (both set by markMaterials)
        material: (vec4 as any)(metalness, roughness, materialReference('userUnlit', 'float'), materialReference('userOpaque', 'float')),
      }),
    )
    // Eight bits are plenty for these three.
    for (const name of ['normal', 'albedo', 'material']) scenePass.getTexture(name).type = THREE.UnsignedByteType
    const colour = scenePass.getTextureNode('output')
    const depth = scenePass.getTextureNode('depth')
    const motion = scenePass.getTextureNode('velocity')
    const albedo = scenePass.getTextureNode('albedo')
    const material = scenePass.getTextureNode('material')
    const normalTex = scenePass.getTextureNode('normal')
    const normal = sample((uv: any) => colorToDirection(normalTex.sample(uv)))

    // ---- 2. lighting effects ----
    const aoPass: any = gtao(depth, normal, camera)
    aoPass.resolutionScale = 1
    aoPass.radius.value = 0.9
    aoPass.thickness.value = 1
    const giPass: any = ssgi(colour, depth, normal, camera)
    giPass.resolutionScale = 0.5
    giPass.sliceCount.value = 2
    giPass.stepCount.value = 10
    giPass.radius.value = 6
    giPass.giIntensity.value = 0.4
    giPass.thickness.value = 1.5
    const reflPass: any = ssr(colour, depth, normal, { metalnessNode: material.r, roughnessNode: material.g, reflectNonMetals: true, diffuseNode: albedo, camera })
    reflPass.resolutionScale = 0.5
    reflPass.maxDistance.value = 14
    reflPass.thickness.value = 0.25
    reflPass.quality.value = 0.6
    reflPass.intensity.value = 1

    // SSGI is built but off: at every strength I tried it lightened the shade (the blue wall most) without adding
    // anything the AO and reflections do not already give, so by default it neither draws nor composites.
    // (window.__ultra.giOn.value = 1 and giPass.updateBeforeType = 'frame' switch it on for comparing.)
    const giOn = uniform(0)
    giPass.updateBeforeType = NodeUpdateType.NONE
    const reflOn = uniform(1)
    const aoOn = uniform(1)
    const unlit = material.b
    // Glass and other see-through things leave a blended value below 1 here: the effects skip them entirely, since
    // they would be computed for whatever is behind the glass (that was the hazy window).
    const solid = material.a.greaterThan(0.995).select(float(1), float(0))
    const lit = float(1).sub(unlit).mul(solid)
    const occlusion = mix(float(1), aoPass.getTextureNode().r, lit.mul(aoOn))
    // Bounce light only fills in the shade: bright, sunlit pixels get none, so the composite does not add energy overall.
    const shade = float(1).sub(luminance(colour.rgb).div(0.5).clamp(0, 1))
    const bounce = albedo.rgb.mul(giPass.rgb).mul(giOn).mul(lit).mul(shade)
    // Only glossy surfaces mirror what is around them, and non-metals only weakly (a Fresnel-ish floor of 25%): rough
    // paint, wood and fabric must not pick up a white veil.
    const gloss = float(1).sub(material.g).clamp(0, 1)
    const mirror = reflPass.rgb.mul(reflOn).mul(lit).mul(gloss.mul(gloss)).mul(mix(float(0.25), float(1), material.r)).mul(0.45)
    const composite = vec4(colour.rgb.mul(occlusion).add(bounce).add(mirror), 1)

    // ---- 3. temporal upscaling ----
    let scale: number = import.meta.env.DEV ? (window as any).__ultraScale ?? 1 : 1
    const input: any = rtt(composite, null, null, { resolutionScale: scale })
    scenePass.setResolutionScale(scale)
    // The internal size is the full size by default (the RTX does 1080p in ~5 ms), so this step is just
    // anti-aliasing: TRAA. The adaptive loop lowers `scale` when frames get slow, and FSR 1 then does the upscale.
    // (TAAU was tried first, at 0.7: its resolve filter is soft and the picture came out blurrier than High.)
    // window.__ultraMode = 'taau' | 'none' and window.__ultraSharp = false compare them in development.
    const mode: string = import.meta.env.DEV ? (window as any).__ultraMode ?? 'traa' : 'traa'
    const upscaled: any = import.meta.env.DEV && mode === 'taau' ? taau(input, depth, motion, camera) : import.meta.env.DEV && mode === 'none' ? input : traa(input, depth, motion, camera)
    const sharp = import.meta.env.DEV ? (window as any).__ultraSharp ?? SHARP : SHARP
    const resolved: any = sharp >= 2 ? upscaled : fsr1(upscaled, sharp)

    // ---- 4. bloom, tone mapping, output ----
    // Only lit surfaces feed it, and only what is much brighter than white paint in sunlight (lamp shades, glints): the
    // page-coloured sky and the white wall must not glow.
    const glow: any = bloom(vec4(resolved.rgb.mul(lit), 1), 0.15, 0.3, 4)
    const hdr = resolved.rgb.add(glow.rgb)
    const toned = renderOutput(vec4(hdr, 1), THREE.AgXToneMapping, THREE.SRGBColorSpace)
    const plain = renderOutput(vec4(hdr, 1), THREE.NoToneMapping, THREE.SRGBColorSpace)

    const pipeline = new RenderPipeline(renderer as any)
    pipeline.outputColorTransform = false // done above, per pixel
    pipeline.outputNode = mix(toned, plain, unlit)

    // Dev only: lets the headless checks tune and toggle the effects.
    if (import.meta.env.DEV) Object.assign(window, { __ultra: { giPass, reflPass, aoPass, glow, giOn, reflOn, aoOn, pipeline, scenePass, resolved, input } })

    const mark = () =>
      scene.traverse((o) => {
        const m = (o as THREE.Mesh).material as any
        if (!m) return
        for (const mm of Array.isArray(m) ? m : [m]) {
          if (!Object.prototype.hasOwnProperty.call(mm, 'userUnlit')) mm.userUnlit = mm.toneMapped === false ? 1 : 0
          mm.userOpaque = mm.transparent || mm.opacity < 1 ? 0 : 1
          // Some leaf materials come out of the glTF as alpha-tested but not depth-writing. WebGL happens to draw them
          // last; WebGPU sorts them front to back, and whatever is behind then paints over them (bare trees).
          if (!mm.transparent && mm.alphaTest > 0 && mm.depthWrite === false) {
            mm.depthWrite = true
            mm.needsUpdate = true
          }
        }
      })
    mark()

    const setEffects: UltraFrame['setEffects'] = (e) => {
      giOn.value = e.gi ? 1 : 0
      reflOn.value = e.reflections ? 1 : 0
      // A pass that is off should not draw at all, not just be multiplied by zero.
      giPass.updateBeforeType = e.gi ? NodeUpdateType.FRAME : NodeUpdateType.NONE
      reflPass.updateBeforeType = e.reflections ? NodeUpdateType.FRAME : NodeUpdateType.NONE
      if (e.scale !== scale) {
        scale = e.scale
        scenePass.setResolutionScale(scale)
        input.setResolutionScale(scale)
      }
    }

    return {
      render: () => {
        if (import.meta.env.DEV) (window as any).__ultraRenders = ((window as any).__ultraRenders ?? 0) + 1
        pipeline.render()
      },
      setEffects,
      markMaterials: mark,
      warm: async () => {
        for (let i = 0; i < 3; i++) {
          pipeline.render()
          await new Promise((r) => requestAnimationFrame(r))
        }
      },
      dispose: () => {
        pipeline.dispose()
        for (const n of [scenePass, aoPass, giPass, reflPass, input, resolved, glow]) n.dispose?.()
      },
    }
  }

  return {
    renderer: renderer as unknown as THREE.WebGLRenderer,
    adapter,
    maxAnisotropy: (renderer as any).getMaxAnisotropy?.() ?? 16,
    nodes: nodeMaterials,
    environment,
    reflection,
    frame,
  }
}
