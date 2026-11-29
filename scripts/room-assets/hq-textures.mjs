// Builds the Studio's high-quality texture set (public/models/hq), which only the Ultra tier loads.
//
// The shipped models (public/models) have textures capped at 512-1024 px, because prepare.py shrank them
// from the original downloads. This script finds the original of each shipped texture, re-encodes it at up to
// 2048 px with better KTX2 settings, and writes a copy of the shipped .glb with ONLY the texture bytes swapped.
// The geometry, the node names, the materials and the meshopt data are copied byte for byte, so room.ts and
// assets.ts treat an HQ file exactly like the normal one.
//
//     node scripts/room-assets/hq-textures.mjs <refs> <extracted> <models> <out> [--dry]
//
//   <refs>       exports/refreences (the original downloads)
//   <extracted>  a folder holding the unzipped vine/, pothos/, zz/ and trees/ archives (see prepare.py)
//   <models>     public/models      <out>  public/models/hq
//
// Needs toktx and ktx (KTX-Software 4.4+) on PATH. A shipped texture is matched to its original by comparing
// downsized pictures; textures with no match (repainted, baked or channel-packed by prepare.py, or already as
// big as their original) are left as shipped.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { MeshoptDecoder } from 'meshoptimizer'
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const [refs, extracted, models, out] = args.filter((a) => !a.startsWith('--'))
if (!out) {
  console.error('usage: node hq-textures.mjs <refs> <extracted> <models> <out> [--dry]')
  process.exit(1)
}
const MAX = Number(process.env.HQ_MAX ?? 2048) // longest side
const ETC1S_QUALITY = Number(process.env.HQ_QUALITY ?? 160) // 1-255 (the normal set ships at 64, normals at 128)
const MATCH = 6 // mean difference (0-255) under which two pictures are the same texture
const SIG = 48

await MeshoptDecoder.ready
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder })
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'room-hq-'))
const run = (cmd, a) => {
  const r = spawnSync(cmd, a, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')}\n${r.stdout}${r.stderr}`)
}

// ---- originals: every picture in the source .glb files, and the loose images of the unzipped archives ----
const sourceGlbs = [
  'Setup and chair/modern_gaming_pc__workspace_setup.glb',
  'New ref/ultrawide_monitor.glb',
  'Laptop/hp_omen_laptop.glb',
  'Controller and stand/bomb_monkey.glb',
  'Controller and stand/ps5.glb',
  'Controller and stand/Untitled.glb',
  'New ref/monstera_deliciosa_potted_mid-century_plant.glb',
  'New ref/Grass and grass land/simple_grass_chunks.glb',
  'New ref/more/sofa.glb',
  'New ref/more/furniture_set.glb',
  'New ref/more/game-ready_arcade_machine.glb',
  'New ref/coffee_mug_school_project.glb',
  'New ref/more/3d_pbr_curved_sofa.glb',
].map((f) => path.join(refs, f))
const originals = [] // { name, sig, file, w, h }
const signature = async (input) => {
  const { data } = await sharp(input).resize(SIG, SIG, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return data
}
const addOriginal = async (name, buf) => {
  try {
    const meta = await sharp(buf).metadata()
    const file = path.join(scratch, `orig-${originals.length}.png`)
    // The decoded original stays on disk (as PNG) for the resize later.
    await sharp(buf).png().toFile(file)
    originals.push({ name, sig: await signature(buf), file, w: meta.width, h: meta.height })
  } catch {
    /* not a picture sharp reads */
  }
}
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : [])
const glbs = [...sourceGlbs.filter((f) => fs.existsSync(f)), ...walk(extracted).filter((f) => /\.glb$/i.test(f))]
for (const f of glbs) {
  const doc = await io.read(f)
  for (const t of doc.getRoot().listTextures()) await addOriginal(`${path.basename(f)}:${t.getName()}`, Buffer.from(t.getImage()))
}
for (const f of walk(extracted).filter((f) => /\.(png|jpe?g)$/i.test(f))) await addOriginal(path.relative(extracted, f), fs.readFileSync(f))
console.log(`${originals.length} original pictures indexed`)

const diff = (a, b) => {
  let s = 0
  for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
  return s / (a.length / 4) / 3
}
const to4 = (n) => Math.max(4, Math.round(n / 4) * 4)

// ---- GLB container: swap image bytes, nothing else ----
function readGlb(file) {
  const b = fs.readFileSync(file)
  const jsonLen = b.readUInt32LE(12)
  const json = JSON.parse(b.subarray(20, 20 + jsonLen).toString('utf8'))
  const binStart = 20 + jsonLen
  const binLen = b.readUInt32LE(binStart)
  return { json, bin: b.subarray(binStart + 8, binStart + 8 + binLen) }
}
function writeGlb(file, json, bin) {
  const pad4 = (n) => (n + 3) & ~3
  const j = Buffer.from(JSON.stringify(json), 'utf8')
  const jp = Buffer.concat([j, Buffer.alloc(pad4(j.length) - j.length, 0x20)])
  const bp = Buffer.concat([bin, Buffer.alloc(pad4(bin.length) - bin.length)])
  const head = Buffer.alloc(12)
  head.write('glTF', 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(12 + 8 + jp.length + 8 + bp.length, 8)
  const ch = (len, type) => {
    const c = Buffer.alloc(8)
    c.writeUInt32LE(len, 0)
    c.write(type, 4, 'latin1')
    return c
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.concat([head, ch(jp.length, 'JSON'), jp, ch(bp.length, 'BIN\0'), bp]))
}

const report = []
let totalBefore = 0
let totalAfter = 0
const manifest = []
for (const file of fs.readdirSync(models).filter((f) => f.endsWith('.glb'))) {
  const src = path.join(models, file)
  const doc = await io.read(src)
  const slots = new Map() // texture -> 'srgb' | 'linear'
  for (const m of doc.getRoot().listMaterials()) {
    for (const t of [m.getBaseColorTexture(), m.getEmissiveTexture()]) if (t) slots.set(t, 'srgb')
    for (const t of [m.getNormalTexture(), m.getOcclusionTexture(), m.getMetallicRoughnessTexture()]) if (t && !slots.has(t)) slots.set(t, 'linear')
  }
  const { json, bin } = readGlb(src)
  const replace = new Map() // image index -> new bytes
  const textures = doc.getRoot().listTextures()
  for (let ti = 0; ti < textures.length; ti++) {
    const t = textures[ti]
    const [w, h] = t.getSize() ?? [0, 0]
    // Decode the shipped KTX2 to a picture to compare with.
    const k = path.join(scratch, `ship-${ti}.ktx2`)
    const p = path.join(scratch, `ship-${ti}.png`)
    fs.writeFileSync(k, t.getImage())
    run('ktx', ['extract', '--transcode', 'rgba8', k, p])
    const sig = await signature(p)
    fs.rmSync(p, { force: true })
    let best = null
    for (const o of originals) {
      const d = diff(sig, o.sig)
      if (!best || d < best.d) best = { d, o }
    }
    const row = { file, texture: t.getName(), shipped: `${w}x${h}`, kb: Math.round(t.getImage().byteLength / 1024) }
    const aspectOk = best && Math.abs(best.o.w / best.o.h - w / h) / (w / h) < 0.03
    if (!best || best.d > MATCH || !aspectOk || Math.max(best.o.w, best.o.h) <= Math.max(w, h)) {
      report.push({ ...row, result: best ? `kept (closest ${best.o.name} ${best.o.w}x${best.o.h}, diff ${best.d.toFixed(1)}${aspectOk ? '' : ', aspect differs'})` : 'kept' })
      continue
    }
    const scale = Math.min(1, MAX / Math.max(best.o.w, best.o.h))
    const nw = to4(best.o.w * scale)
    const nh = to4(best.o.h * scale)
    if (Math.max(nw, nh) <= Math.max(w, h)) {
      report.push({ ...row, result: 'kept (the original is no bigger than the cap)' })
      continue
    }
    const space = slots.get(t) === 'srgb' ? 'srgb' : 'linear'
    if (dry) {
      report.push({ ...row, result: `would use ${best.o.name} ${best.o.w}x${best.o.h} -> ${nw}x${nh} (${space}, diff ${best.d.toFixed(1)})` })
      continue
    }
    const png = path.join(scratch, `hq-${ti}.png`)
    await sharp(best.o.file).resize(nw, nh, { fit: 'fill', kernel: 'lanczos3' }).png().toFile(png)
    const ktx2 = path.join(scratch, `hq-${ti}.ktx2`)
    run('toktx', ['--t2', '--encode', 'etc1s', '--qlevel', String(ETC1S_QUALITY), '--clevel', '4', '--genmipmap', '--assign_oetf', space, '--assign_primaries', 'bt709', ktx2, png])
    const bytes = fs.readFileSync(ktx2)
    replace.set(ti, bytes) // glTF-Transform lists textures in the order of the file's images
    totalBefore += t.getImage().byteLength
    totalAfter += bytes.length
    report.push({ ...row, result: `-> ${nw}x${nh}, ${Math.round(bytes.length / 1024)} KB (${best.o.name}, diff ${best.d.toFixed(1)}, ${space})` })
  }
  if (dry || !replace.size) continue
  // Rebuild the BIN chunk: the same views in the same order, with the swapped images at their new sizes.
  const views = json.bufferViews
  const imageViews = new Map(json.images.map((im, i) => [im.bufferView, i]))
  const chunks = []
  let offset = 0
  for (let i = 0; i < views.length; i++) {
    const v = views[i]
    // A meshopt view keeps its compressed bytes in buffer 0 at the extension's offset (the view itself describes
    // the unused uncompressed fallback in buffer 1); every other view lives in buffer 0 at its own offset.
    const place = v.extensions?.EXT_meshopt_compression ?? v
    if ((place.buffer ?? v.buffer) !== 0) continue
    const swap = imageViews.has(i) ? replace.get(imageViews.get(i)) : undefined
    const data = swap ?? bin.subarray(place.byteOffset ?? 0, (place.byteOffset ?? 0) + place.byteLength)
    const start = (offset + 3) & ~3
    chunks.push(Buffer.alloc(start - offset), data)
    place.byteOffset = start
    place.byteLength = data.length
    offset = start + data.length
  }
  json.buffers[0].byteLength = offset
  writeGlb(path.join(out, file), json, Buffer.concat(chunks))
  manifest.push(file)
}
if (!dry) {
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify(manifest))
}
for (const r of report) console.log(`${r.file.padEnd(18)} ${r.texture.slice(0, 32).padEnd(32)} ${r.shipped.padEnd(10)} ${String(r.kb).padStart(4)} KB  ${r.result}`)
console.log(`texture bytes swapped: ${(totalBefore / 1024).toFixed(0)} KB -> ${(totalAfter / 1024).toFixed(0)} KB`)
fs.rmSync(scratch, { recursive: true, force: true })
