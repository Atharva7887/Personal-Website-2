import * as THREE from 'three'
import { CubeRenderTarget, NodeUpdateType, PMREMGenerator, RenderPipeline, WebGPURenderer } from 'three/webgpu'
import {
  colorToDirection, diffuseColor, directionToColor, float, materialReference, metalness, mix, mrt, normalView, output, pass, renderOutput, roughness, rtt, sample, uniform, velocity, vec4,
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
const SHARP = 0.15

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

  const frame: UltraBackend['frame'] = (scene, camera) => {
    // ---- 1. the scene pass ----
    const scenePass: any = pass(scene, camera)
    scenePass.setMRT(
      mrt({
        output,
        velocity,
        normal: directionToColor(normalView),
        albedo: vec4(diffuseColor.rgb, 1),
        // metalness, roughness, and 1 for materials that skip tone mapping (set by markMaterials)
        material: (vec4 as any)(metalness, roughness, materialReference('userUnlit', 'float'), 1),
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
    aoPass.resolutionScale = 0.5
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

    const giOn = uniform(1)
    const reflOn = uniform(1)
    const aoOn = uniform(1)
    const unlit = material.b
    const lit = float(1).sub(unlit)
    const occlusion = mix(float(1), aoPass.getTextureNode().r, lit.mul(0.9).mul(aoOn))
    const bounce = albedo.rgb.mul(giPass.rgb).mul(giOn).mul(lit)
    // Only glossy surfaces mirror what is around them, and non-metals only weakly (a Fresnel-ish floor of 25%): rough
    // paint, wood and fabric must not pick up a white veil.
    const gloss = float(1).sub(material.g).clamp(0, 1)
    const mirror = reflPass.rgb.mul(reflOn).mul(lit).mul(gloss.mul(gloss)).mul(mix(float(0.25), float(1), material.r)).mul(1.5)
    const composite = vec4(colour.rgb.mul(occlusion).add(bounce).add(mirror), 1)

    // ---- 3. temporal upscaling ----
    let scale = 0.7
    const input: any = rtt(composite, null, null, { resolutionScale: scale })
    scenePass.setResolutionScale(scale)
    // TAAU rebuilds the full-size image from the jittered internal frames. Its resolve filter is soft (a slowly
    // turning view, like the overview, came out blurrier than High), so FSR 1's contrast-adaptive sharpening
    // (RCAS, with its edge-aware upscale a no-op at this point) follows it.
    // (TRAA at the internal size + FSR 1 for the upscale was tried first: its jitter did not land, so edges stayed
    // stair-stepped on a still view. window.__ultraMode = 'traa' | 'none' | 'nosharp' compares them in development.)
    const mode: string = import.meta.env.DEV ? (window as any).__ultraMode ?? 'taau' : 'taau'
    const upscaled: any = import.meta.env.DEV && mode === 'traa' ? fsr1(traa(input, depth, motion, camera), 0.25) : import.meta.env.DEV && mode === 'none' ? input : taau(input, depth, motion, camera)
    if (upscaled.currentFrameWeight !== undefined) upscaled.currentFrameWeight = 0.07 // a bit more of each new frame: less smear while the view turns
    const resolved: any = import.meta.env.DEV && mode === 'nosharp' ? upscaled : fsr1(upscaled, SHARP)

    // ---- 4. bloom, tone mapping, output ----
    // Only lit surfaces feed it, and only what is much brighter than white paint in sunlight (lamp shades, glints): the
    // page-coloured sky and the white wall must not glow.
    const glow: any = bloom(vec4(resolved.rgb.mul(lit), 1), 0.25, 0.3, 2.6)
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
          if (mm.userUnlit === undefined) mm.userUnlit = mm.toneMapped === false ? 1 : 0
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
