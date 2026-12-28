import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Eye,
  Home,
  Shield,
  SlidersHorizontal,
  Wind,
  X,
} from 'lucide-react'
import {
  CLEAR_AIR_BASELINE_PM25,
  computeContrastTransmittance,
  computeLungDose,
  computeMieVisibility,
  simulateIndoorPm25Decay,
  type ActivityLevel,
  type ExposureTier,
  type MaskType,
  type PurifierCadrMode,
  type WindowState,
} from '../lib/exposurePhysics'

interface ExposureSimulatorPanelProps {
  open: boolean
  onClose: () => void
  pm25: number | null
  pm10?: number | null
  windSpeedMs: number | null
  isSampleFallback?: boolean
  sampleLabel?: string | null
  locationLabel?: string
}

const ACTIVITY_OPTIONS: { id: ActivityLevel; label: string }[] = [
  { id: 'resting', label: 'Rest' },
  { id: 'walking', label: 'Walk' },
  { id: 'running', label: 'Run/Cycle' },
]

const MASK_OPTIONS: { id: MaskType; label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'surgical', label: 'Surgical' },
  { id: 'n95', label: 'N95' },
]

const WINDOW_OPTIONS: { id: WindowState; label: string }[] = [
  { id: 'closed', label: 'Closed' },
  { id: 'open', label: 'Open' },
]

const PURIFIER_OPTIONS: { id: PurifierCadrMode; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'eco', label: 'Eco' },
  { id: 'turbo', label: 'Turbo' },
]

function getTierStyle(tier: ExposureTier): {
  accent: string
  badgeClass: string
} {
  switch (tier) {
    case 'Minimal':
      return {
        accent: '#34d399',
        badgeClass: 'border-emerald-500/20 bg-emerald-500/10 text-emerald-400',
      }
    case 'Moderate':
      return {
        accent: '#2dd4bf',
        badgeClass: 'border-teal-500/20 bg-teal-500/10 text-teal-400',
      }
    case 'Elevated':
      return {
        accent: '#fbbf24',
        badgeClass: 'border-amber-500/20 bg-amber-500/10 text-amber-400',
      }
    case 'High':
      return {
        accent: '#fb923c',
        badgeClass: 'border-orange-500/20 bg-orange-500/10 text-orange-400',
      }
    case 'Severe':
      return {
        accent: '#fb7185',
        badgeClass: 'border-rose-500/20 bg-rose-500/10 text-rose-400',
      }
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function lerpRgb(
  c1: [number, number, number],
  c2: [number, number, number],
  t: number,
): string {
  const clamped = Math.min(1, Math.max(0, t))
  const r = Math.round(lerp(c1[0], c2[0], clamped))
  const g = Math.round(lerp(c1[1], c2[1], clamped))
  const b = Math.round(lerp(c1[2], c2[2], clamped))
  return `rgb(${r}, ${g}, ${b})`
}

function formatDurationMinutes(minutes: number): string {
  const totalMinutes = Math.round(minutes)
  if (totalMinutes < 60) return `${totalMinutes} min`
  const hrs = Math.floor(totalMinutes / 60)
  const mins = totalMinutes % 60
  return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`
}

interface HazeCanvasProps {
  extinctionPerKm: number
  pm25Used: number
  windSpeedMs: number | null
}

function HazeCanvasPreview({
  extinctionPerKm,
  pm25Used,
  windSpeedMs,
}: HazeCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const targetExtRef = useRef(extinctionPerKm)
  const targetPmRef = useRef(pm25Used)
  const windRef = useRef(windSpeedMs ?? 2.8)
  const scheduleRedrawRef = useRef<(() => void) | null>(null)
  targetExtRef.current = extinctionPerKm
  targetPmRef.current = pm25Used
  windRef.current = windSpeedMs ?? 2.8

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches

    let currentExt = targetExtRef.current
    let currentPm = targetPmRef.current
    let rafId = 0
    let lastTime = performance.now()
    let logicalWidth = Math.max(240, Math.round(canvas.getBoundingClientRect().width))
    let logicalHeight = Math.max(120, Math.round(canvas.getBoundingClientRect().height))

    const syncCanvasSize = (w: number, h: number) => {
      logicalWidth = Math.max(240, Math.round(w))
      logicalHeight = Math.max(120, Math.round(h))
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const targetW = Math.round(logicalWidth * dpr)
      const targetH = Math.round(logicalHeight * dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }
    }

    syncCanvasSize(logicalWidth, logicalHeight)

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            const entry = entries[0]
            if (!entry) return
            syncCanvasSize(entry.contentRect.width, entry.contentRect.height)
            if (reducedMotion) scheduleRedrawRef.current?.()
          })
        : null
    resizeObserver?.observe(canvas)

    const motes = Array.from({ length: 34 }, (_, idx) => ({
      x: ((idx * 73) % 100) / 100,
      y: ((idx * 41 + 17) % 88) / 100,
      r: 0.7 + (idx % 3) * 0.45,
      speed: 0.012 + (idx % 5) * 0.004,
      phase: idx * 0.9,
    }))

    // Deterministic urban skyline column definitions per optical layer
    const skylineMid = [
      0.26, 0.44, 0.34, 0.56, 0.39, 0.62, 0.31, 0.48, 0.54, 0.35, 0.46, 0.58,
      0.3, 0.42, 0.5, 0.36,
    ]
    const skylineNear = [
      0.3, 0.52, 0.38, 0.24, 0.58, 0.42, 0.33, 0.49, 0.28, 0.44, 0.36, 0.26,
    ]

    const drawFrame = (now: number) => {
      const dt = Math.min(0.05, (now - lastTime) / 1000)
      lastTime = now

      // Smoothly ease extinction & PM2.5 when toggling Live vs Clean Air
      const ease = reducedMotion ? 1 : 1 - Math.exp(-dt * 6.5)
      currentExt = lerp(currentExt, targetExtRef.current, ease)
      currentPm = lerp(currentPm, targetPmRef.current, ease)

      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const width = logicalWidth
      const height = logicalHeight
      const targetW = Math.round(width * dpr)
      const targetH = Math.round(height * dpr)
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW
        canvas.height = targetH
      }

      ctx.save()
      ctx.scale(dpr, dpr)

      // Normalized optical haze index [0..1]
      const hazeIndex = Math.min(1, 1 - Math.exp(-currentExt * 1.45))
      const horizonY = height * 0.72

      // Sky gradient shifts from crisp indigo-sapphire to warm dusty smog scatter
      const zenithColor = lerpRgb([7, 17, 36], [22, 23, 30], hazeIndex)
      const midSkyColor = lerpRgb([16, 40, 74], [52, 46, 41], hazeIndex)
      const horizonVeilRgb: [number, number, number] = [
        Math.round(lerp(36, 114, hazeIndex)),
        Math.round(lerp(72, 95, hazeIndex)),
        Math.round(lerp(110, 75, hazeIndex)),
      ]
      const horizonColor = `rgb(${horizonVeilRgb[0]}, ${horizonVeilRgb[1]}, ${horizonVeilRgb[2]})`

      const skyGrad = ctx.createLinearGradient(0, 0, 0, horizonY + 14)
      skyGrad.addColorStop(0, zenithColor)
      skyGrad.addColorStop(0.58, midSkyColor)
      skyGrad.addColorStop(1, horizonColor)
      ctx.fillStyle = skyGrad
      ctx.fillRect(0, 0, width, height)

      // Solar / lunar Mie forward-scattering glow near horizon
      const sunX = width * 0.74
      const sunY = height * 0.34
      const haloRadius = lerp(34, 108, hazeIndex)
      const halo = ctx.createRadialGradient(
        sunX,
        sunY,
        2,
        sunX,
        sunY,
        haloRadius,
      )
      const sunCoreAlpha = lerp(0.88, 0.28, hazeIndex)
      halo.addColorStop(0, `rgba(255, 244, 218, ${sunCoreAlpha})`)
      halo.addColorStop(
        0.35,
        `rgba(253, 214, 158, ${lerp(0.24, 0.3, hazeIndex)})`,
      )
      halo.addColorStop(1, 'rgba(253, 214, 158, 0)')
      ctx.fillStyle = halo
      ctx.fillRect(0, 0, width, horizonY + 20)

      // Crisp solar disc when air is clear
      if (hazeIndex < 0.72) {
        ctx.beginPath()
        ctx.arc(sunX, sunY, 7.5, 0, Math.PI * 2)
        ctx.fillStyle = `rgba(255, 250, 236, ${lerp(0.9, 0.08, hazeIndex / 0.72)})`
        ctx.fill()
      }

      // Layer 0: Distant mountain ridge at 7.5 km
      const ridgeTrans = computeContrastTransmittance(currentExt, 7.5)
      ctx.fillStyle = lerpRgb(horizonVeilRgb, [18, 30, 50], ridgeTrans)
      ctx.beginPath()
      ctx.moveTo(0, height)
      for (let x = 0; x <= width; x += 14) {
        const nx = x / width
        const ridgeH =
          Math.sin(nx * 5.2 + 0.4) * 14 +
          Math.cos(nx * 11.4) * 6 +
          Math.sin(nx * 2.1) * 8
        ctx.lineTo(x, horizonY - 22 - ridgeH)
      }
      ctx.lineTo(width, height)
      ctx.closePath()
      ctx.fill()

      // Layer 1: Outer urban skyline at 3.2 km
      const farCityTrans = computeContrastTransmittance(currentExt, 3.2)
      ctx.fillStyle = lerpRgb(horizonVeilRgb, [13, 22, 38], farCityTrans)
      const farStep = width / skylineMid.length
      skylineMid.forEach((hNorm, i) => {
        const bw = farStep * 0.82
        const bh = hNorm * (height * 0.42)
        ctx.fillRect(i * farStep + 1, horizonY + 6 - bh, bw, bh + height * 0.3)
      })

      // Layer 2: Midtown silhouette at 1.4 km
      const midCityTrans = computeContrastTransmittance(currentExt, 1.4)
      ctx.fillStyle = lerpRgb(horizonVeilRgb, [10, 16, 28], midCityTrans)
      const nearStep = width / skylineNear.length
      skylineNear.forEach((hNorm, i) => {
        const bw = nearStep * 0.76
        const bh = hNorm * (height * 0.46)
        const bx = i * nearStep + nearStep * 0.1
        const by = horizonY + 12 - bh
        ctx.fillRect(bx, by, bw, bh + height * 0.3)

        // Subtle lit building windows attenuated by Beer-Lambert transmittance
        if (midCityTrans > 0.25 && i % 2 === 0) {
          ctx.fillStyle = `rgba(186, 230, 253, ${0.22 * midCityTrans})`
          for (let wy = by + 6; wy < horizonY + 2; wy += 9) {
            ctx.fillRect(bx + 4, wy, Math.max(2, bw * 0.22), 2)
          }
          ctx.fillStyle = lerpRgb(horizonVeilRgb, [10, 16, 28], midCityTrans)
        }
      })

      // Layer 3: Foreground ground & silhouette at 0.35 km
      const fgTrans = computeContrastTransmittance(currentExt, 0.35)
      ctx.fillStyle = lerpRgb(horizonVeilRgb, [7, 11, 19], fgTrans)
      ctx.fillRect(0, horizonY + 14, width, height - horizonY)

      // Atmospheric haze veil gradient over lower horizon
      const veilGrad = ctx.createLinearGradient(0, horizonY * 0.45, 0, height)
      veilGrad.addColorStop(0, 'rgba(0,0,0,0)')
      veilGrad.addColorStop(
        0.7,
        `rgba(${horizonVeilRgb[0]}, ${horizonVeilRgb[1]}, ${horizonVeilRgb[2]}, ${lerp(0.08, 0.58, hazeIndex)})`,
      )
      veilGrad.addColorStop(
        1,
        `rgba(${horizonVeilRgb[0]}, ${horizonVeilRgb[1]}, ${horizonVeilRgb[2]}, ${lerp(0.04, 0.32, hazeIndex)})`,
      )
      ctx.fillStyle = veilGrad
      ctx.fillRect(0, 0, width, height)

      // Suspended aerosol motes drifting with wind speed
      const moteDensity = Math.min(1, currentPm / 180)
      if (moteDensity > 0.04) {
        const driftScale = reducedMotion
          ? 0
          : Math.max(0.4, Math.min(2.6, windRef.current / 3))
        motes.forEach((m) => {
          m.x = (m.x + m.speed * dt * driftScale) % 1
          const px = m.x * width
          const py =
            m.y * height +
            (reducedMotion ? 0 : Math.sin(now * 0.001 + m.phase) * 2.5)
          ctx.beginPath()
          ctx.arc(px, py, m.r, 0, Math.PI * 2)
          ctx.fillStyle = `rgba(226, 214, 195, ${0.18 * moteDensity})`
          ctx.fill()
        })
      }

      ctx.restore()

      if (!reducedMotion) {
        rafId = window.requestAnimationFrame(drawFrame)
      }
    }

    scheduleRedrawRef.current = () => {
      if (reducedMotion) {
        if (rafId) window.cancelAnimationFrame(rafId)
        rafId = window.requestAnimationFrame(drawFrame)
      }
    }

    rafId = window.requestAnimationFrame(drawFrame)
    return () => {
      resizeObserver?.disconnect()
      scheduleRedrawRef.current = null
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [])

  // Ensure reduced-motion mode still redraws once whenever inputs change
  useEffect(() => {
    scheduleRedrawRef.current?.()
  }, [extinctionPerKm, pm25Used, windSpeedMs])

  return (
    <canvas
      ref={canvasRef}
      className="block h-36 w-full"
      aria-label="Real-time Mie scattering atmospheric visibility simulation"
    />
  )
}

export function ExposureSimulatorPanel({
  open,
  onClose,
  pm25,
  pm10,
  windSpeedMs,
  isSampleFallback = false,
  sampleLabel = null,
  locationLabel,
}: ExposureSimulatorPanelProps) {
  const [compareCleanAir, setCompareCleanAir] = useState(false)
  const [activity, setActivity] = useState<ActivityLevel>('walking')
  const [mask, setMask] = useState<MaskType>('none')
  const [durationMin, setDurationMin] = useState(60)
  const [windowState, setWindowState] = useState<WindowState>('closed')
  const [purifierMode, setPurifierMode] = useState<PurifierCadrMode>('eco')
  const [hoveredMinute, setHoveredMinute] = useState<number | null>(null)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  const activePm25ForHaze = compareCleanAir ? null : pm25
  const activePm10ForHaze = compareCleanAir ? null : pm10

  const visibility = useMemo(
    () => computeMieVisibility(activePm25ForHaze, activePm10ForHaze, 2.5),
    [activePm25ForHaze, activePm10ForHaze],
  )

  const lungDose = useMemo(
    () =>
      computeLungDose({
        pm25_ug_m3: pm25,
        durationMin,
        activity,
        mask,
      }),
    [pm25, durationMin, activity, mask],
  )

  const indoorDecay = useMemo(
    () =>
      simulateIndoorPm25Decay({
        outdoorPm25_ug_m3: pm25,
        windowState,
        purifierMode,
        durationMin: 240,
        stepMin: 10,
      }),
    [pm25, windowState, purifierMode],
  )

  if (!open) return null

  const tierStyle = getTierStyle(lungDose.exposureTier)

  // SVG chart coordinates
  const svgW = 360
  const svgH = 128
  const padL = 30
  const padR = 12
  const padT = 12
  const padB = 22
  const plotW = svgW - padL - padR
  const plotH = svgH - padT - padB

  const maxDataY = Math.max(
    indoorDecay.safeThresholdUgM3 * 1.4,
    indoorDecay.outdoorPm25Used * 0.9,
    ...indoorDecay.points.map((p) => p.indoorPm25),
  )
  const yMax = Math.max(25, Math.ceil(maxDataY / 10) * 10)
  const xForMin = (min: number) => padL + (min / 240) * plotW
  const yForVal = (val: number) =>
    padT + plotH - (Math.min(yMax, Math.max(0, val)) / yMax) * plotH

  const linePath = indoorDecay.points
    .map(
      (pt, i) =>
        `${i === 0 ? 'M' : 'L'}${xForMin(pt.minute).toFixed(1)},${yForVal(pt.indoorPm25).toFixed(1)}`,
    )
    .join(' ')

  const areaPath = `${linePath} L${xForMin(240).toFixed(1)},${(padT + plotH).toFixed(1)} L${xForMin(0).toFixed(1)},${(padT + plotH).toFixed(1)} Z`

  const safeY = yForVal(indoorDecay.safeThresholdUgM3)
  const reachesSafe =
    indoorDecay.minutesToSafeThreshold != null &&
    indoorDecay.minutesToSafeThreshold <= 240
  const curveColor =
    indoorDecay.finalIndoorPm25 <= indoorDecay.safeThresholdUgM3
      ? '#34d399'
      : indoorDecay.exceedsSafeAtSteadyState
        ? '#fbbf24'
        : '#38bdf8'

  const hoveredPoint =
    hoveredMinute != null
      ? indoorDecay.points.reduce((best, pt) =>
          Math.abs(pt.minute - hoveredMinute) <
          Math.abs(best.minute - hoveredMinute)
            ? pt
            : best,
        )
      : null

  const updateScrubFromClientX = (
    svg: SVGSVGElement,
    clientX: number,
    clientY: number,
  ) => {
    const ctm = svg.getScreenCTM()
    let svgX: number
    if (ctm) {
      const pt = svg.createSVGPoint()
      pt.x = clientX
      pt.y = clientY
      svgX = pt.matrixTransform(ctm.inverse()).x
    } else {
      const rect = svg.getBoundingClientRect()
      svgX = ((clientX - rect.left) / rect.width) * svgW
    }
    const min = ((svgX - padL) / plotW) * 240
    if (min >= 0 && min <= 240) {
      setHoveredMinute(min)
    } else {
      setHoveredMinute(null)
    }
  }

  return (
    <section
      aria-label="Physical haze and lung-dose simulator"
      className="glass-panel brisa-scroll pointer-events-auto flex max-h-full w-[min(calc(100vw-2rem),430px)] flex-col overflow-y-auto rounded-xl text-[#FAFAFA]"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <SlidersHorizontal
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-[#A1A1AA]"
          />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-[0.11em] text-[#FAFAFA]">
                Exposure &amp; Haze Lab
              </h2>
              {isSampleFallback && (
                <span className="rounded-md border border-amber-500/20 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-400">
                  {sampleLabel ?? 'Sample Fallback'}
                </span>
              )}
            </div>
            {locationLabel && (
              <p className="mt-0.5 truncate tabular-nums text-[11px] text-[#8E95A2]">
                {locationLabel}
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="brisa-icon-btn shrink-0"
          aria-label="Close Exposure and Haze Lab"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>

      {/* 1. Mie-Scattering Atmospheric Haze Preview */}
      <div className="space-y-3 border-b border-white/[0.08] px-5 py-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Eye aria-hidden="true" className="h-3.5 w-3.5 text-[#A1A1AA]" />
            <span className="brisa-section-label">Mie Optical Visibility</span>
          </div>

          <div
            role="tablist"
            aria-label="Atmospheric haze reference mode"
            className="brisa-segmented inline-flex text-[11px]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={!compareCleanAir}
              onClick={() => setCompareCleanAir(false)}
              className={`brisa-segmented-btn px-2.5 py-1 ${
                !compareCleanAir
                  ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              {isSampleFallback ? 'Sample' : 'Live'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={compareCleanAir}
              onClick={() => setCompareCleanAir(true)}
              className={`brisa-segmented-btn px-2.5 py-1 ${
                compareCleanAir
                  ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-400'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              Clean Air
            </button>
          </div>
        </div>

        <div className="relative overflow-hidden rounded-lg border border-white/[0.08]">
          <HazeCanvasPreview
            extinctionPerKm={visibility.extinctionPerKm}
            pm25Used={visibility.pm25Used}
            windSpeedMs={windSpeedMs}
          />

          {/* Contrast scrim for bottom atmospheric metrics */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-24"
            style={{
              background:
                'linear-gradient(to top, rgba(17,17,19,0.92) 0%, rgba(17,17,19,0.68) 25%, rgba(17,17,19,0.30) 52%, rgba(17,17,19,0.08) 78%, rgba(17,17,19,0) 100%)',
            }}
          />

          {/* Top overlay readout */}
          <div className="pointer-events-none absolute inset-x-3 top-2.5 flex items-center justify-between gap-2 text-[11px]">
            <span className="rounded-md border border-white/[0.08] bg-[#111113]/90 px-2 py-0.5 font-medium text-[#FAFAFA]">
              {visibility.visibilityCategory}
            </span>
            <span className="rounded-md border border-white/[0.08] bg-[#111113]/90 px-2 py-0.5 tabular-nums text-[#FAFAFA]">
              {visibility.isClearAirBaseline
                ? `Baseline ${CLEAR_AIR_BASELINE_PM25.toFixed(0)} µg/m³`
                : `${visibility.pm25Used.toFixed(1)} µg/m³`}
            </span>
          </div>

          {/* Bottom atmospheric metrics strip */}
          <div className="pointer-events-none absolute inset-x-3 bottom-2.5 flex items-end justify-between gap-3 text-[#FAFAFA]">
            <div>
              <div className="text-[11px] font-medium uppercase tracking-wider text-[#A1A1AA]">
                Visual Range
              </div>
              <div className="text-xl font-light tracking-tight leading-tight tabular-nums">
                {visibility.visualRangeKm >= 100
                  ? `${Math.round(visibility.visualRangeKm)}`
                  : visibility.visualRangeKm.toFixed(1)}{' '}
                <span className="text-xs text-[#A1A1AA]">km</span>
              </div>
            </div>

            <div className="text-right tabular-nums text-[11px] leading-snug text-[#A1A1AA]">
              <div>b_ext {visibility.extinctionPerKm.toFixed(3)} km⁻¹</div>
              <div>
                {(visibility.contrastAttenuationFactor * 100).toFixed(0)}%
                contrast loss @ {visibility.referenceDistanceKm} km
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 2. Inhaled Lung-Dose Calculator */}
      <div className="space-y-3 border-b border-white/[0.08] px-5 py-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Activity
              aria-hidden="true"
              className="h-3.5 w-3.5 text-[#A1A1AA]"
            />
            <span className="brisa-section-label">Inhaled Lung Dose</span>
          </div>
          <span
            className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${
              lungDose.isClearAirBaseline
                ? 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]'
                : tierStyle.badgeClass
            }`}
          >
            {lungDose.isClearAirBaseline
              ? `Assumed ${CLEAR_AIR_BASELINE_PM25} µg/m³ Baseline`
              : `${lungDose.exposureTier} Exposure`}
          </span>
        </div>

        {/* Hero Dose Readout */}
        <div className="flex items-baseline justify-between gap-4">
          <div>
            <div className="flex items-baseline gap-1.5 tabular-nums">
              <span
                className="text-3xl font-light tracking-tight leading-none"
                style={{ color: tierStyle.accent }}
              >
                {lungDose.inhaledPm25Ug < 10
                  ? lungDose.inhaledPm25Ug.toFixed(1)
                  : Math.round(lungDose.inhaledPm25Ug)}
              </span>
              <span className="text-xs text-[#8E95A2]">µg inhaled</span>
            </div>
            <div className="mt-1 text-[11px] tabular-nums text-[#8E95A2]">
              {lungDose.retainedLungDoseUg.toFixed(1)} µg retained in alveoli
            </div>
          </div>

          <div
            className="text-right tabular-nums"
            title="Modeled 24h Reference (300 µg; WHO 15 µg/m³ × assumed 20 m³/day)"
          >
            <div className="text-base font-semibold text-[#FAFAFA]">
              {lungDose.whoDailyBudgetPct.toFixed(0)}%
            </div>
            <div className="text-[11px] text-[#8E95A2]">
              of Modeled 24h Ref (300 µg)
            </div>
          </div>
        </div>

        {/* Activity & Mask segmented pills */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <div className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wider text-[#8E95A2]">
              <Wind aria-hidden="true" className="h-3 w-3 text-[#8E95A2]" />
              <span>Activity</span>
            </div>
            <div
              role="tablist"
              aria-label="Activity level"
              className="brisa-segmented grid grid-cols-3 gap-0.5"
            >
              {ACTIVITY_OPTIONS.map((opt) => {
                const active = activity === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setActivity(opt.id)}
                    className={`brisa-segmented-btn px-1.5 py-1.5 text-[11px] leading-tight ${
                      active
                        ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                        : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                    }`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wider text-[#8E95A2]">
              <Shield aria-hidden="true" className="h-3 w-3 text-[#8E95A2]" />
              <span>Mask</span>
            </div>
            <div
              role="tablist"
              aria-label="Mask protection"
              className="brisa-segmented grid grid-cols-3 gap-0.5"
            >
              {MASK_OPTIONS.map((opt) => {
                const active = mask === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setMask(opt.id)}
                    className={`brisa-segmented-btn px-1.5 py-1.5 text-[11px] leading-tight ${
                      active
                        ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                        : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                    }`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        {/* Duration Slider */}
        <div className="space-y-1.5 pt-0.5">
          <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
            <span className="text-[#A1A1AA]">
              Exposure Duration:{' '}
              <span className="font-semibold text-[#FAFAFA]">
                {formatDurationMinutes(durationMin)}
              </span>
            </span>
            <span className="text-[11px] text-[#8E95A2]">
              {lungDose.minuteVentilationLMin.toFixed(1)} L/min ·{' '}
              {Math.round(lungDose.totalAirVolumeL).toLocaleString()} L
            </span>
          </div>
          <input
            type="range"
            min={15}
            max={240}
            step={5}
            value={durationMin}
            onChange={(e) => setDurationMin(Number(e.target.value))}
            aria-label="Exposure duration in minutes"
            className="brisa-slider w-full"
          />
          <div className="flex justify-between text-[11px] tabular-nums text-[#8E95A2]">
            <span>15m</span>
            <span>1h</span>
            <span>2h</span>
            <span>3h</span>
            <span>4h</span>
          </div>
        </div>
      </div>

      {/* 3. Indoor PM2.5 Decay Simulator */}
      <div className="space-y-3 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Home aria-hidden="true" className="h-3.5 w-3.5 text-[#A1A1AA]" />
            <span className="brisa-section-label">Indoor 4h Decay</span>
          </div>
          <span className="tabular-nums text-[11px] text-[#8E95A2]">
            {indoorDecay.isClearAirBaseline ? (
              <span className="text-[#8E95A2]">
                Assumed {CLEAR_AIR_BASELINE_PM25} µg/m³ outdoor baseline
              </span>
            ) : indoorDecay.minutesToSafeThreshold === 0 ? (
              <span className="font-medium text-emerald-300">
                Below 15 µg/m³
              </span>
            ) : reachesSafe ? (
              <span className="font-medium text-emerald-300">
                Reaches 15 µg/m³ in ~
                {formatDurationMinutes(indoorDecay.minutesToSafeThreshold!)}
              </span>
            ) : (
              <span className="font-medium text-amber-300">
                Steady {indoorDecay.steadyStatePm25.toFixed(0)} µg/m³
              </span>
            )}
          </span>
        </div>

        {/* Windows & Purifier controls */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium uppercase tracking-wider text-[#8E95A2]">
              Windows
            </div>
            <div
              role="tablist"
              aria-label="Window state"
              className="brisa-segmented grid grid-cols-2 gap-0.5"
            >
              {WINDOW_OPTIONS.map((opt) => {
                const active = windowState === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setWindowState(opt.id)}
                    className={`brisa-segmented-btn px-2 py-1.5 text-[11px] leading-tight ${
                      active
                        ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                        : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                    }`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium uppercase tracking-wider text-[#8E95A2]">
              Purifier CADR
            </div>
            <div
              role="tablist"
              aria-label="Air purifier mode"
              className="brisa-segmented grid grid-cols-3 gap-0.5"
            >
              {PURIFIER_OPTIONS.map((opt) => {
                const active = purifierMode === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setPurifierMode(opt.id)}
                    className={`brisa-segmented-btn px-1.5 py-1.5 text-[11px] leading-tight ${
                      active
                        ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                        : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                    }`}
                  >
                    {opt.label}
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        {/* Crisp SVG Time-Series Curve */}
        <div className="relative">
          <svg
            viewBox={`0 0 ${svgW} ${svgH}`}
            className="h-32 w-full touch-pan-y overflow-visible select-none"
            role="img"
            aria-label={`Projected 4-hour indoor PM2.5 concentration curve starting at ${indoorDecay.initialIndoorPm25.toFixed(0)} and reaching ${indoorDecay.finalIndoorPm25.toFixed(1)} micrograms per cubic meter`}
            onPointerLeave={() => setHoveredMinute(null)}
            onPointerCancel={() => setHoveredMinute(null)}
            onPointerDown={(e) =>
              updateScrubFromClientX(e.currentTarget, e.clientX, e.clientY)
            }
            onPointerMove={(e) =>
              updateScrubFromClientX(e.currentTarget, e.clientX, e.clientY)
            }
          >
            <defs>
              <linearGradient
                id="brisaIndoorFill"
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={curveColor} stopOpacity="0.3" />
                <stop offset="100%" stopColor={curveColor} stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {/* Horizontal grid lines */}
            {[0, 0.5, 1].map((frac) => {
              const val = yMax * frac
              const y = yForVal(val)
              return (
                <g key={frac}>
                  <line
                    x1={padL}
                    x2={svgW - padR}
                    y1={y}
                    y2={y}
                    stroke="rgba(255,255,255,0.07)"
                    strokeWidth="1"
                  />
                  <text
                    x={padL - 5}
                    y={y + 3}
                    textAnchor="end"
                    fill="#cbd5e1"
                    fontSize="10"
                  >
                    {Math.round(val)}
                  </text>
                </g>
              )
            })}

            {/* WHO 15 ug/m^3 24-hour guideline reference line */}
            <line
              x1={padL}
              x2={svgW - padR}
              y1={safeY}
              y2={safeY}
              stroke="rgba(52, 211, 153, 0.6)"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
            <text
              x={svgW - padR}
              y={safeY - 4}
              textAnchor="end"
              fill="#6ee7b7"
              fontSize="9.5"
            >
              15 µg/m³ WHO 24h guideline
            </text>

            {/* Area & Trajectory Line */}
            <path d={areaPath} fill="url(#brisaIndoorFill)" />
            <path
              d={linePath}
              fill="none"
              stroke={curveColor}
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {/* Crossing marker when safe threshold is reached */}
            {reachesSafe && indoorDecay.minutesToSafeThreshold! > 0 && (
              <g>
                <circle
                  cx={xForMin(indoorDecay.minutesToSafeThreshold!)}
                  cy={safeY}
                  r="3.5"
                  fill="#34d399"
                  stroke="#09090b"
                  strokeWidth="1.5"
                />
              </g>
            )}

            {/* Hover / touch scrub cursor */}
            {hoveredPoint && (
              <g>
                <line
                  x1={xForMin(hoveredPoint.minute)}
                  x2={xForMin(hoveredPoint.minute)}
                  y1={padT}
                  y2={padT + plotH}
                  stroke="rgba(255,255,255,0.26)"
                  strokeWidth="1"
                />
                <circle
                  cx={xForMin(hoveredPoint.minute)}
                  cy={yForVal(hoveredPoint.indoorPm25)}
                  r="3.5"
                  fill={curveColor}
                  stroke="#09090b"
                  strokeWidth="1.5"
                />
              </g>
            )}

            {/* X-axis ticks */}
            {[0, 60, 120, 180, 240].map((m) => (
              <text
                key={m}
                x={xForMin(m)}
                y={svgH - 4}
                textAnchor={m === 0 ? 'start' : m === 240 ? 'end' : 'middle'}
                fill="#8E95A2"
                fontSize="10"
              >
                {m / 60}h
              </text>
            ))}
          </svg>

          {hoveredPoint && (
            <div className="pointer-events-none absolute top-0 left-8 rounded-md border border-white/[0.14] bg-[#18181B] px-2.5 py-0.5 text-[11px] tabular-nums text-[#FAFAFA]">
              +{hoveredPoint.minute} min · {hoveredPoint.indoorPm25.toFixed(1)}{' '}
              µg/m³
            </div>
          )}

          {/* Keyboard-focusable timeline scrubber */}
          <div className="mt-1.5 space-y-1">
            <div className="flex items-center justify-between text-[11px] tabular-nums text-[#8E95A2]">
              <span>Inspect timeline</span>
              <span>
                {hoveredPoint
                  ? `+${hoveredPoint.minute} min · ${hoveredPoint.indoorPm25.toFixed(1)} µg/m³`
                  : '0–240 min'}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={240}
              step={10}
              value={hoveredPoint?.minute ?? 0}
              onFocus={(e) => setHoveredMinute(Number(e.currentTarget.value))}
              onChange={(e) => setHoveredMinute(Number(e.target.value))}
              onBlur={() => setHoveredMinute(null)}
              aria-label="Inspect indoor PM2.5 decay timeline"
              aria-valuetext={
                hoveredPoint
                  ? `At ${hoveredPoint.minute} minutes, ${hoveredPoint.indoorPm25.toFixed(1)} micrograms per cubic meter`
                  : `At 0 minutes, ${indoorDecay.initialIndoorPm25.toFixed(1)} micrograms per cubic meter`
              }
              className="brisa-slider w-full"
            />
          </div>
        </div>

        {/* Summary footer */}
        <div className="flex items-center justify-between gap-2 border-t border-white/[0.08] pt-2 text-[11px] tabular-nums text-[#A1A1AA]">
          <span>
            Start{' '}
            <strong className="font-semibold text-[#FAFAFA]">
              {indoorDecay.initialIndoorPm25.toFixed(0)}
            </strong>{' '}
            → 4h{' '}
            <strong className="font-semibold text-[#FAFAFA]">
              {indoorDecay.finalIndoorPm25.toFixed(1)}
            </strong>{' '}
            µg/m³
          </span>
          <span className="text-[11px] text-[#8E95A2]">
            {indoorDecay.achPerHour.toFixed(2)} +{' '}
            {indoorDecay.purifierAchPerHour.toFixed(1)} ACH
          </span>
        </div>
      </div>
    </section>
  )
}
