import type * as THREE from 'three'
import type { Color, Vector2, Vector3 } from 'three'

// What the room and the WebGPU backend (ultra.ts) agree on. Types only: this file must never pull in
// three/webgpu, because the room's WebGL path imports it and Balanced and High visitors must not download that.

/** The sky dome's parameters, shared by its GLSL shader and its TSL port (each reads the same objects). */
export interface SkyUniforms {
  zenith: { value: Color }
  horizon: { value: Color }
  glow: { value: Color }
  below: { value: Color }
  sunDir: { value: Vector3 }
  sunSize: { value: number }
  glowSize: { value: number }
  warm: { value: number }
  cloudLit: { value: Color }
  cloudShade: { value: Color }
  cover: { value: number }
  time: { value: number }
}
export interface GroundUniforms {
  ground: { value: Color }
  horizon: { value: Color }
  fade: { value: Vector2 }
}
export interface WaterUniforms {
  uTime: { value: number }
  uEnv: { value: THREE.Texture | null }
  uCentre: { value: Vector3 }
  uRadius: { value: number }
  uShallow: { value: Color }
  uDeep: { value: Color }
  uLight: { value: number }
  uReflGain: { value: number }
  uSunDir: { value: Vector3 }
  uSunColor: { value: Color }
  uSunPower: { value: number }
}

/** Node-material twins of the room's hand-written GLSL materials, for the WebGPU path. */
export interface NodeMaterials {
  sky: (u: SkyUniforms) => THREE.Material
  ground: (u: GroundUniforms) => THREE.Material
  /** The returned material's `userData.setEnv` hands it the reflection cube map once it exists. */
  water: (u: WaterUniforms) => THREE.Material
  /** Reeds, grasses and cattails sway in the wind on a vertex hook GLSL patches in; this is the twin. */
  sway: (m: THREE.Material, time: { value: number }) => void
}

export interface UltraFrame {
  /** Draws the scene through the post pipeline. */
  render: () => void
  /** Steps of the adaptive loop: bounce light, reflections, and the internal resolution (1 = native). */
  setEffects: (e: { gi: boolean; reflections: boolean; scale: number }) => void
  /** Compiles every shader before the first frame, so the loader lifts onto a finished picture. */
  warm: () => Promise<void>
  /** Call after models arrive: marks materials that must skip tone mapping (screens, lamps, sky). */
  markMaterials: () => void
  dispose: () => void
}

export interface UltraBackend {
  /** A WebGPURenderer, driven through the same calls as the room's WebGLRenderer. */
  renderer: THREE.WebGLRenderer
  /** The GPU the browser gave us, for the dev hook and for people who ask. */
  adapter: string
  maxAnisotropy: number
  nodes: NodeMaterials
  /** Image-based lighting from a scene (the room's RoomEnvironment). */
  environment: (scene: THREE.Scene) => { texture: THREE.Texture; dispose: () => void }
  /** A cube map the pond reflects: `update` photographs `scene` from `camera`'s position. */
  reflection: (size: number) => { texture: THREE.Texture; camera: THREE.CubeCamera; update: (scene: THREE.Scene) => void; dispose: () => void }
  /** Builds the post pipeline for a scene and camera. */
  frame: (scene: THREE.Scene, camera: THREE.PerspectiveCamera) => UltraFrame
}
