// Graphics tiers for the Studio, and a guess at which GPU the browser gave us.
//
// A page cannot pick the GPU itself: `powerPreference: 'high-performance'` is only a hint. Mac browsers honour
// it, but Chrome on Windows usually keeps the integrated GPU. So we ask anyway, then read which GPU we got,
// and if it looks integrated we say how to switch (a Chrome flag, or Windows' per-app graphics setting).

export type Tier = 'balanced' | 'high' | 'ultra'
export type TierChoice = 'auto' | Tier

export interface TierSettings {
  /** Highest pixel ratio this tier draws at (the adaptive loop can still drop below it). */
  maxRatio: number
  /** Starting shadow-map size. */
  shadow: number
  /** PCF soft shadows (smoother edges, costlier) instead of plain PCF. */
  softShadows: boolean
  /** Texture anisotropy (sharper floors and walls at a glancing angle). */
  anisotropy: number
  /** AgX tone mapping (richer highlights) instead of ACES. */
  agx: boolean
}

export function tierSettings(t: Tier, maxAnisotropy: number): TierSettings {
  const dpr = window.devicePixelRatio || 1
  const small = window.innerWidth < 800
  if (t === 'balanced') return { maxRatio: Math.min(dpr, 1.25), shadow: 2048, softShadows: false, anisotropy: Math.min(4, maxAnisotropy), agx: false }
  // High and Ultra share the WebGL settings; Ultra adds the WebGPU effects on top where the browser has WebGPU.
  return { maxRatio: Math.min(dpr, 2), shadow: small ? 2048 : 4096, softShadows: true, anisotropy: maxAnisotropy, agx: true }
}

export type GpuKind = 'discrete' | 'integrated' | 'apple' | 'mobile' | 'software' | 'unknown'
export interface GpuInfo {
  kind: GpuKind
  /** A readable name ("NVIDIA GeForce RTX 4060 Laptop GPU"), when the browser shares it. */
  name: string | null
  windows: boolean
}

let cached: GpuInfo | null = null

/** Reads the GPU name from a throwaway WebGL context. Browsers may hide it (Firefox's fingerprinting protection). */
export function detectGpu(): GpuInfo {
  if (cached) return cached
  const windows = /Windows/i.test(navigator.userAgent)
  const mobile = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent))
  let raw = ''
  try {
    const c = document.createElement('canvas')
    const gl = c.getContext('webgl2', { powerPreference: 'high-performance' }) || c.getContext('webgl', { powerPreference: 'high-performance' })
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      raw = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  } catch {
    /* no WebGL: the Studio shows its fallback anyway */
  }
  // Chrome wraps the name: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU (0x...) Direct3D11 ...)".
  const angle = /ANGLE \([^,]+,\s*(.+?)(?:\s*\(0x[0-9a-f]+\))?(?:\s*Direct3D|\s*OpenGL|\s*Vulkan|,|\)$)/i.exec(raw)
  const name = (angle ? angle[1] : raw).trim() || null
  const s = raw.toLowerCase()
  let kind: GpuKind = 'unknown'
  if (/swiftshader|llvmpipe|software|microsoft basic render/.test(s)) kind = 'software'
  else if (mobile) kind = 'mobile'
  else if (/apple m\d|apple gpu/.test(s)) kind = 'apple'
  else if (/geforce|rtx|gtx|quadro|nvidia|radeon rx|radeon pro|arc\(tm\) a|arc a\d|intel arc a/.test(s)) kind = 'discrete'
  else if (/intel|uhd|iris|radeon\(tm\) graphics|radeon graphics|vega \d+ graphics|adreno|mali/.test(s)) kind = 'integrated'
  cached = { kind, name, windows }
  return cached
}

export const hasWebGPU = () => typeof navigator !== 'undefined' && 'gpu' in navigator

/** What Auto picks for this device. */
export function autoTier(gpu: GpuInfo = detectGpu()): Tier {
  if (gpu.kind === 'discrete' || gpu.kind === 'apple') return 'high'
  return 'balanced'
}

export const resolveTier = (choice: TierChoice): Tier => (choice === 'auto' ? autoTier() : choice)

const KEY = 'studio:graphics'
export function loadChoice(): TierChoice {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'auto' || v === 'balanced' || v === 'high' || v === 'ultra') return v
  } catch {
    /* storage blocked: fall back to Auto */
  }
  return 'auto'
}
export function saveChoice(c: TierChoice) {
  try {
    localStorage.setItem(KEY, c)
  } catch {
    /* ignore */
  }
}
