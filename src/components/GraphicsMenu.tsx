import { useEffect, useId, useRef, useState } from 'react'
import { autoTier, detectGpu, hasWebGPU, type GpuInfo, type TierChoice } from '../three/room/quality'

const LABEL: Record<TierChoice, string> = { auto: 'Auto', balanced: 'Balanced', high: 'High', ultra: 'Ultra' }
const NOTE: Record<Exclude<TierChoice, 'auto'>, string> = {
  balanced: 'Lighter: lower resolution and simpler shadows. For integrated graphics and phones.',
  high: 'Full resolution, soft 4K shadows, AgX colour and the sharpest texture filtering.',
  ultra: 'High, plus WebGPU lighting: screen-space ray-traced reflections and bounce light, temporal upscaling. Needs a dedicated GPU.',
}
const FLAG = 'chrome://flags/#force-high-performance-gpu'

/** The Studio's graphics settings: a tier, plus a tip when the browser is running on integrated graphics. */
export function GraphicsMenu({ choice, onChoice, dark, ultraReady }: { choice: TierChoice; onChoice: (c: TierChoice) => void; dark: boolean; ultraReady: boolean }) {
  const [open, setOpen] = useState(false)
  const [gpu, setGpu] = useState<GpuInfo | null>(null)
  const [copied, setCopied] = useState(false)
  const id = useId()
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => setGpu(detectGpu()), [])
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onDown)
    }
  }, [open])

  const webgpu = hasWebGPU()
  const auto = gpu ? autoTier(gpu) : 'balanced'
  const integrated = gpu?.kind === 'integrated'
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(FLAG)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      /* the address is visible to copy by hand */
    }
  }

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={id}
        className={'btn min-h-[44px] px-4 text-sm ' + (dark ? 'border border-white/30 bg-[#0b0d1a]/60 backdrop-blur hover:border-white' : 'btn-ghost bg-white/60')}
      >
        Graphics: {LABEL[choice]}
      </button>
      {open && (
        <section
          id={id}
          aria-label="Graphics settings"
          className="absolute right-0 top-full z-20 mt-2 w-[min(21rem,calc(100vw-2rem))] origin-top-right animate-[pop_.3s_cubic-bezier(.2,.8,.2,1.3)] rounded-3xl bg-white p-5 text-left text-sm text-ink shadow-[0_20px_60px_-20px_rgba(12,15,20,.5)]"
        >
          <h2 className="font-display text-lg font-semibold">Graphics</h2>
          <p className="mt-1 text-slate">{gpu?.name ? `Running on ${gpu.name}.` : 'Your browser does not share which GPU it uses.'}</p>
          <fieldset className="mt-3 space-y-1">
            <legend className="sr-only">Quality</legend>
            {(['auto', 'balanced', 'high', 'ultra'] as TierChoice[]).map((c) => {
              const disabled = c === 'ultra' && (!webgpu || !ultraReady)
              return (
                <label key={c} className={'flex cursor-pointer gap-3 rounded-2xl p-2.5 transition-colors ' + (choice === c ? 'bg-fog' : 'hover:bg-fog/60') + (disabled ? ' cursor-not-allowed opacity-50' : '')}>
                  <input type="radio" name={id + '-tier'} className="mt-1 accent-[#2f45ff]" checked={choice === c} disabled={disabled} onChange={() => onChoice(c)} />
                  <span>
                    <span className="font-medium">{LABEL[c]}</span>
                    <span className="block text-slate">
                      {c === 'auto'
                        ? `Picks ${LABEL[auto]} for this device, and steps down if frames get slow.`
                        : c === 'ultra' && !webgpu
                          ? 'Needs WebGPU, which this browser does not have.'
                          : c === 'ultra' && !ultraReady
                            ? 'Coming soon.'
                            : NOTE[c]}
                    </span>
                  </span>
                </label>
              )
            })}
          </fieldset>

          {integrated && (
            <div className="mt-4 rounded-2xl bg-fog p-4">
              <p className="font-medium">Using integrated graphics</p>
              <p className="mt-1 text-slate">
                Your browser can't switch GPUs by itself. If this computer has a dedicated GPU (NVIDIA or AMD), make your browser use it:
              </p>
              <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-slate">
                <li>
                  Chrome or Edge: open{' '}
                  <button type="button" onClick={copy} className="link break-all font-mono text-xs text-ink">
                    {FLAG}
                  </button>{' '}
                  {copied ? '(copied)' : '(click to copy)'}, set it to Enabled, then relaunch.
                </li>
                {gpu?.windows && <li>Or: Windows Settings → System → Display → Graphics, pick your browser, choose High performance, then restart it.</li>}
              </ol>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
