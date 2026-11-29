import * as THREE from 'three'
import { CubeTexture, MeshBasicNodeMaterial } from 'three/webgpu'
import {
  Fn, abs, acos, attribute, cameraPosition, clamp, cos, cubeTexture, dot, float, floor, fract, length, max, mix, normalize, positionGeometry, positionLocal, positionWorld,
  pow, reference, reflect, sin, smoothstep, sqrt, uniform, vec2, vec3, vec4,
} from 'three/tsl'
import type { GroundUniforms, NodeMaterials, SkyUniforms, WaterUniforms } from './gpu'

// TSL twins of the room's GLSL materials (sky.ts, pond.ts), for the WebGPU path. They read the very same
// uniform objects the GLSL versions do (reference nodes read `.value` every frame), so sky.set(), the pond's
// look and the clock keep working without a second set of parameters. The maths follows the GLSL line by line;
// where it differs, a comment says why.
//
// WGSL's smoothstep needs edge0 < edge1 (GLSL tolerates the reverse), so the sky's "falling" smoothsteps are
// written as 1 - smoothstep(low, high, x), which is the same curve.

/* eslint-disable @typescript-eslint/no-explicit-any */
const f = (u: { value: number }) => reference('value', 'float', u as any) as any
const vec = (v: { value: any }): any => uniform(v.value) // a Color or Vector shared by reference: set() on it shows up here
const fall = (hi: any, x: any) => float(1).sub(smoothstep(0, hi, x)) // smoothstep(hi, 0, x)

const hash: any = Fn(([p]: any[]) => fract(sin(dot(p, vec2(127.1, 311.7))).mul(43758.5453)))
const vnoise: any = Fn(([p]: any[]) => {
  const i = floor(p)
  const fr = fract(p)
  const u: any = fr.mul(fr).mul(float(3).sub(fr.mul(2)))
  return mix(mix(hash(i), hash(i.add(vec2(1, 0))), u.x), mix(hash(i.add(vec2(0, 1))), hash(i.add(vec2(1, 1))), u.x), u.y)
})
const fbm = (p0: any) => {
  // Five octaves, unrolled (the GLSL loops over constants).
  let p = p0
  let v: any = float(0)
  let a = 0.5
  for (let k = 0; k < 5; k++) {
    v = v.add(vnoise(p).mul(a))
    p = p.mul(2.03).add(vec2(1.7, 9.2))
    a *= 0.5
  }
  return v
}

/** Marks a material as drawing final colours itself: the post pipeline then skips tone mapping for it (ultra.ts). */
const unlit = (m: any) => {
  m.userUnlit = 1
  return m as THREE.Material
}

function sky(u: SkyUniforms) {
  const d: any = normalize(positionLocal)
  const h = d.y
  const warm = f(u.warm)
  const zenith = vec(u.zenith)
  const horizon = vec(u.horizon)
  const glow = vec(u.glow)
  const sunDir: any = normalize(vec(u.sunDir))
  const sunSize = f(u.sunSize)
  const glowSize = f(u.glowSize)
  const cover = f(u.cover)
  const time = f(u.time)

  // Above the horizon: horizon colour rising into the zenith (a sunset keeps more of its warm band).
  const up = pow(clamp(h, 0, 1), mix(0.55, 0.35, warm))
  let col: any = mix(horizon, zenith, up)
  // A purple band between the warm horizon and the deep sky at sunset.
  col = mix(col, mix(horizon, zenith, 0.5).mul(vec3(0.9, 0.62, 0.95)), warm.mul(smoothstep(0.02, 0.15, h)).mul(float(1).sub(smoothstep(0.15, 0.45, h))).mul(0.6))
  // The sun's glow, stronger near the horizon.
  const a = acos(clamp(dot(d, sunDir), -1, 1))
  col = mix(col, glow, fall(glowSize, a).mul(0.75))
  // The disc, with a soft edge.
  col = mix(col, vec3(1, 0.97, 0.9), float(1).sub(smoothstep(sunSize.mul(0.8), sunSize, a)))
  // Clouds: a layer overhead, seen in perspective, drifting slowly. Lit on the side towards the sun.
  // (No `if (h > 0)` here: the cover term is already zero below the horizon, and the divisor is kept positive.)
  const uv = d.xz.div(max(h, 0).add(0.18)).mul(1.6).add(vec2(time.mul(0.012), time.mul(0.004)))
  const n = fbm(uv)
  const c = smoothstep(float(1).sub(cover), float(1).sub(cover).add(0.18), n).mul(smoothstep(0, 0.1, h))
  const lit = clamp(normalize(vec3(d.x, 0, d.z)).dot(normalize(vec3(sunDir.x, 0, sunDir.z))).mul(0.5).add(0.5), 0, 1)
  const thick = smoothstep(0.45, 0.95, n)
  let cc: any = mix(vec(u.cloudLit), vec(u.cloudShade), thick.mul(float(1).sub(lit.mul(0.6))))
  cc = mix(cc, glow, fall(glowSize.mul(1.4), a).mul(0.6)) // rims catch the sun's glow
  col = mix(col, cc, c.mul(0.92))
  // Below the horizon: fade quickly to the page colour.
  col = mix(vec(u.below), col, smoothstep(-0.12, 0.02, h))

  // The GLSL dome sits at the far end of the depth range; here it is simply drawn first, ignoring depth.
  const m: any = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false })
  m.colorNode = vec4(col, 1)
  return unlit(m)
}

function ground(u: GroundUniforms) {
  const dist = length(positionWorld.xz.sub(vec2(-5, 0)))
  const fade: any = vec(u.fade as any)
  const m: any = new MeshBasicNodeMaterial({ fog: false })
  m.colorNode = (vec4 as any)(mix(vec(u.ground), vec(u.horizon), smoothstep(fade.x, fade.y, dist)), 1)
  return unlit(m)
}

function water(u: WaterUniforms) {
  const time = f(u.uTime)
  const centre = vec(u.uCentre)
  const radius = f(u.uRadius)
  // Three layers of slow noise drifting different ways: a calm surface that is never quite still.
  const height: any = Fn(([p, fine]: any[]) => {
    const rot = vec2(p.x.mul(0.8).add(p.y.mul(0.6)), p.x.mul(-0.6).add(p.y.mul(0.8))) // mat2(0.8, -0.6, 0.6, 0.8) * p
    let hh: any = vnoise(p.mul(0.9).add(vec2(time.mul(0.035), time.mul(0.02)))).mul(0.6)
    hh = hh.add(vnoise(rot.mul(2.3).add(vec2(time.mul(-0.05), time.mul(0.04)))).mul(0.3))
    return hh.add(vnoise(p.mul(5.5).add(vec2(time.mul(0.08), time.mul(-0.06)))).mul(0.1).mul(fine))
  })

  const vDepth = attribute('aDepth', 'float')
  const toCam = cameraPosition.sub(positionWorld)
  const dist = length(toCam)
  const V = toCam.div(dist)
  const p = positionWorld.xz
  const fine = float(1).sub(smoothstep(6, 16, dist)) // the finest ripples fade with distance, so they do not shimmer
  const e = 0.04
  const h0 = height(p, fine)
  const g = vec2(height(p.add(vec2(e, 0)), fine).sub(h0), height(p.add(vec2(0, e)), fine).sub(h0)).div(e)
  const N = normalize(vec3(g.x.mul(-0.1), 1, g.y.mul(-0.1)))

  const cosT = clamp(dot(N, V), 0, 1)
  const fres = clamp(float(0.035).add(pow(float(1).sub(cosT), 3.6).mul(0.965)), 0, 1)

  // What the water reflects: the captured sky and garden, taken from where the pond's centre is.
  const R0 = reflect(V.negate(), N)
  const R = vec3(R0.x, abs(R0.y), R0.z)
  const rel = positionWorld.sub(centre)
  const b = dot(rel, R)
  const c = dot(rel, rel).sub(radius.mul(radius))
  const dir = rel.add(R.mul(b.negate().add(sqrt(max(b.mul(b).sub(c), 0)))))
  const env: any = cubeTexture(new CubeTexture(), normalize(dir), float(1.5)) // set to the real cube map once the room has photographed itself
  const refl = env.rgb.mul(f(u.uReflGain))

  // Its body: clear and greenish over the shallow shelf, dark teal in the middle. Over the shelf you see the bed.
  const body = mix(vec(u.uShallow), vec(u.uDeep), smoothstep(0.02, 0.4, vDepth)).mul(f(u.uLight))
  const bodyA = mix(0.08, 0.84, smoothstep(0, 0.34, vDepth))
  const edge = smoothstep(0, 0.05, vDepth) // no hard line where it meets the bank

  // The sun on it: a tight glint that breaks up on the ripples, and a broad sheen round it.
  const sd = max(dot(R, normalize(vec(u.uSunDir))), 0)
  const glint = vec(u.uSunColor).mul(pow(sd, 900).mul(14).add(pow(sd, 60).mul(0.5))).mul(f(u.uSunPower))

  const premult = refl.mul(fres).add(body.mul(float(1).sub(fres)).mul(bodyA)).add(glint.mul(fres).mul(4)).mul(edge)
  const alpha = fres.add(float(1).sub(fres).mul(bodyA)).mul(edge)

  // The GLSL writes premultiplied colour; a node material blends straight colour, so divide the alpha back out.
  const m: any = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false })
  m.colorNode = vec4(premult.div(max(alpha, 1e-4)), alpha)
  m.userData.setEnv = (tex: THREE.Texture) => {
    env.value = tex
  }
  return unlit(m)
}

/** The reed sway (pond.ts patches the same formula into the vertex shader), as a position node on the material. */
function sway(m: THREE.Material, time: { value: number }) {
  const t = f(time)
  const ph = positionLocal.x.mul(1.7).add(positionLocal.z.mul(2.3)) // GLSL uses the instance's own position; the blade's base is the same thing
  const y2 = positionGeometry.y.mul(positionGeometry.y)
  ;(m as any).positionNode = positionLocal.add(vec3(sin(t.mul(1.3).add(ph)).mul(0.07).mul(y2), 0, cos(t.mul(0.9).add(ph.mul(1.3))).mul(0.05).mul(y2)))
}

export const nodeMaterials: NodeMaterials = { sky, ground, water, sway }
