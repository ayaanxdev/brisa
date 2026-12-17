import {
  Activity,
  Ban,
  ChevronUp,
  Clock,
  Eye,
  Flame,
  Gauge,
  Navigation2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Thermometer,
  Wind,
} from 'lucide-react'
import {
  Bar,
  BarChart,
  Cell,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { BRAND } from '../config/brand'
import type {
  AdvisoryLanguage,
  AirAdvisoryResponse,
  CleanestWindow,
  CurrentAirResponse,
  HotspotItem,
  Pm25TrendPoint,
} from '../types/air'
import {
  formatRejectionReason,
  formatSourceLabel,
  getNaqiTone,
} from '../lib/aqiTheme'
import { compassLabel, isWithinUpwindCone } from '../lib/geo'
import { computeMieVisibility } from '../lib/exposurePhysics'

const ADVISORY_LANGUAGES: { id: AdvisoryLanguage; label: string }[] = [
  { id: 'en', label: 'EN' },
  { id: 'hi', label: 'हिन्दी' },
  { id: 'hinglish', label: 'Hinglish' },
  { id: 'kn', label: 'ಕನ್ನಡ' },
]

// Slice location-local YYYY-MM-DDTHH:MM strings directly to avoid browser-timezone drift.
function formatHourShort(isoTime: string): string {
  const tPart = isoTime.split('T')[1]
  return tPart ? tPart.slice(0, 5) : isoTime
}

function toLocalWallMinuteKey(isoTime: string): string {
  return isoTime.trim().slice(0, 16)
}

function TrendSparkline48h({
  points,
  cleanestWindow,
}: {
  points: Pm25TrendPoint[]
  cleanestWindow: CleanestWindow | null | undefined
}) {
  if (points.length < 2) return null

  const width = 320
  const height = 56
  const padX = 4
  const padY = 6
  const plotW = width - padX * 2
  const plotH = height - padY * 2

  const values = points.map((p) => p.pm25_ug_m3)
  const minVal = Math.min(...values)
  const maxVal = Math.max(...values)
  const span = Math.max(1, maxVal - minVal)

  const xForIdx = (idx: number) =>
    padX + (idx / Math.max(1, points.length - 1)) * plotW
  const yForVal = (val: number) =>
    padY + plotH - ((val - minVal) / span) * plotH

  const pathD = points
    .map(
      (pt, i) =>
        `${i === 0 ? 'M' : 'L'}${xForIdx(i).toFixed(1)},${yForVal(pt.pm25_ug_m3).toFixed(1)}`,
    )
    .join(' ')

  const areaD = `${pathD} L${xForIdx(points.length - 1).toFixed(1)},${(padY + plotH).toFixed(1)} L${xForIdx(0).toFixed(1)},${(padY + plotH).toFixed(1)} Z`

  const firstForecastIdx = points.findIndex((p) => p.is_forecast)
  const nowIdx =
    firstForecastIdx > 0
      ? firstForecastIdx - 1
      : firstForecastIdx === 0
        ? 0
        : points.length - 1
  const nowX = xForIdx(nowIdx)

  let winStartIdx = -1
  let winEndIdx = -1
  let winDotIdx = -1
  if (cleanestWindow) {
    const startKey = toLocalWallMinuteKey(cleanestWindow.start_time)
    const endKey = toLocalWallMinuteKey(cleanestWindow.end_time)
    const firstKey = toLocalWallMinuteKey(points[0].time)
    const lastKey = toLocalWallMinuteKey(points[points.length - 1].time)

    if (endKey > firstKey && startKey <= lastKey) {
      const foundStart = points.findIndex(
        (p) => toLocalWallMinuteKey(p.time) >= startKey,
      )
      winStartIdx = foundStart >= 0 ? foundStart : 0

      const foundEnd = points.findIndex(
        (p) => toLocalWallMinuteKey(p.time) >= endKey,
      )
      winEndIdx = foundEnd >= 0 ? foundEnd : points.length - 1

      winDotIdx = points.findIndex(
        (p) => toLocalWallMinuteKey(p.time) === startKey,
      )
    }
  }

  return (
    <div className="space-y-1">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-14 w-full overflow-visible"
        role="img"
        aria-label={`48-hour PM2.5 trend from ${minVal.toFixed(1)} to ${maxVal.toFixed(1)} micrograms per cubic meter`}
      >
        <defs>
          <linearGradient id="brisa-trend-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#38bdf8" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {winStartIdx >= 0 && winEndIdx > winStartIdx && (
          <rect
            x={xForIdx(winStartIdx)}
            y={padY - 2}
            width={Math.max(6, xForIdx(winEndIdx) - xForIdx(winStartIdx))}
            height={plotH + 4}
            rx={3}
            fill="rgba(52, 211, 153, 0.16)"
          />
        )}

        <path d={areaD} fill="url(#brisa-trend-fill)" />
        <path
          d={pathD}
          fill="none"
          stroke="#38bdf8"
          strokeWidth={1.6}
          strokeLinejoin="round"
          strokeLinecap="round"
        />

        <line
          x1={nowX}
          y1={padY - 2}
          x2={nowX}
          y2={padY + plotH + 2}
          stroke="rgba(255, 255, 255, 0.25)"
          strokeWidth={1}
          strokeDasharray="2 3"
        />
        <circle
          cx={nowX}
          cy={yForVal(points[nowIdx].pm25_ug_m3)}
          r={2.5}
          fill="#38bdf8"
          stroke="#06090f"
          strokeWidth={1.2}
        />

        {winDotIdx >= 0 && (
          <circle
            cx={xForIdx(winDotIdx)}
            cy={yForVal(points[winDotIdx].pm25_ug_m3)}
            r={2.6}
            fill="#34d399"
            stroke="#06090f"
            strokeWidth={1.2}
          />
        )}
      </svg>

      <div className="flex items-center justify-between text-[10px] tabular-nums text-slate-400">
        <span>-24h</span>
        <span className="text-slate-300">Now</span>
        <span>+24h</span>
      </div>
    </div>
  )
}

interface AirTelemetryPanelProps {
  air: CurrentAirResponse | null
  hotspots: HotspotItem[]
  loading: boolean
  isSampleFallback: boolean
  sampleLabel?: string | null
  collapsed: boolean
  onToggleCollapse: () => void
  advisory: AirAdvisoryResponse | null
  advisoryLoading: boolean
  advisoryError: string | null
  advisoryLanguage: AdvisoryLanguage
  onAdvisoryLanguageChange: (language: AdvisoryLanguage) => void
  simulatorOpen?: boolean
  onToggleSimulator?: () => void
}

export function AirTelemetryPanel({
  air,
  hotspots,
  loading,
  isSampleFallback,
  sampleLabel = null,
  collapsed,
  onToggleCollapse,
  advisory,
  advisoryLoading,
  advisoryError,
  advisoryLanguage,
  onAdvisoryLanguageChange,
  simulatorOpen = false,
  onToggleSimulator,
}: AirTelemetryPanelProps) {
  const tone = getNaqiTone(air?.aqi.india_naqi ?? null)
  const mieVisibility = computeMieVisibility(air?.pm25_ug_m3, air?.pm10_ug_m3)
  const windFrom = air?.wind.from_deg ?? null
  const windToward = windFrom != null ? (windFrom + 180) % 360 : null

  const usedStations = air?.provenance.used_stations ?? []
  const excludedStations = air?.provenance.excluded_stations ?? []
  const spikeRejections = air?.provenance.spike_rejections ?? []

  const chartData = usedStations.slice(0, 6).map((s) => {
    const upwind =
      s.lat != null && s.lon != null && air
        ? isWithinUpwindCone(
            air.coordinates.lat,
            air.coordinates.lon,
            s.lat,
            s.lon,
            windFrom,
            60,
          )
        : false
    return {
      name:
        s.station_name.length > 15
          ? `${s.station_name.slice(0, 14)}…`
          : s.station_name,
      fullName: s.station_name,
      sharePct: Number((s.weight_share * 100).toFixed(1)),
      pm25: s.pm25_ug_m3,
      upwind,
    }
  })

  const upwindHotspots = hotspots.filter((h) =>
    air
      ? isWithinUpwindCone(
          air.coordinates.lat,
          air.coordinates.lon,
          h.latitude,
          h.longitude,
          windFrom,
          60,
        )
      : h.is_upwind,
  )

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapse}
        className="glass-pill pointer-events-auto inline-flex min-h-[36px] items-center gap-3 rounded-full px-4 py-2 text-xs text-slate-100 transition-colors hover:bg-white/10"
        aria-label="Expand air quality telemetry panel"
      >
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 rounded-full"
          style={{ backgroundColor: tone.accent }}
        />
        <span className="font-semibold tabular-nums">
          {air?.pm25_ug_m3 != null ? `${air.pm25_ug_m3.toFixed(1)} µg/m³` : '--'}
        </span>
        <span className="text-slate-300 tabular-nums">
          NAQI {air?.aqi.india_naqi ?? '--'}
        </span>
        <ChevronUp
          aria-hidden="true"
          className="h-3.5 w-3.5 rotate-180 text-slate-300"
        />
      </button>
    )
  }

  const isInitialSkeleton = air == null && loading

  return (
    <aside
      aria-label="Air quality telemetry and provenance"
      className="glass-panel brisa-scroll pointer-events-auto flex max-h-full w-[min(calc(100vw-2rem),390px)] flex-col overflow-y-auto rounded-3xl text-slate-100"
    >
      {/* Header status strip */}
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-slate-200">
          <Activity
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-sky-400"
          />
          <span className="truncate text-[11px] font-semibold uppercase tracking-[0.1em] text-slate-200">
            {air
              ? formatSourceLabel(air.source_type)
              : loading
                ? 'Querying'
                : 'Unavailable'}
          </span>
          {isSampleFallback && (
            <span className="shrink-0 rounded-full border border-amber-400/40 bg-amber-400/14 px-2 py-0.5 text-[10px] font-medium text-amber-200">
              {sampleLabel ?? 'Sample Fallback'}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span className="tabular-nums text-[11px] text-slate-300">
            {loading
              ? 'Syncing…'
              : air
                ? `${air.coordinates.lat.toFixed(4)}, ${air.coordinates.lon.toFixed(4)}`
                : '--'}
          </span>
          <button
            type="button"
            onClick={onToggleCollapse}
            className="brisa-icon-btn lg:hidden"
            aria-label="Collapse telemetry panel"
          >
            <ChevronUp aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Hero PM2.5 + Uncertainty */}
      <div className="border-b border-white/[0.08] px-5 py-4">
        {isInitialSkeleton ? (
          <div className="animate-pulse space-y-3 py-1" aria-busy="true">
            <div className="h-3 w-24 rounded bg-white/10" />
            <div className="h-11 w-40 rounded-lg bg-white/10" />
            <div className="h-12 w-full rounded-xl bg-white/[0.06]" />
          </div>
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-4">
              <div>
                <div className="brisa-section-label text-slate-300">
                  Fused PM2.5
                </div>
                <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                  <span
                    className="text-5xl font-light tracking-tight leading-none"
                    style={{ color: tone.accent }}
                  >
                    {air?.pm25_ug_m3 != null
                      ? air.pm25_ug_m3.toFixed(1)
                      : '--'}
                  </span>
                  <span className="text-sm text-slate-300">µg/m³</span>
                </div>
              </div>

              <div className="text-right tabular-nums">
                <div className="text-[11px] font-medium uppercase tracking-[0.08em] text-slate-300">
                  Uncertainty
                </div>
                <div className="mt-1 text-lg font-medium text-slate-100">
                  {air?.pm25_uncertainty_ug_m3 != null
                    ? `±${air.pm25_uncertainty_ug_m3.toFixed(1)}`
                    : '--'}
                </div>
                <div className="text-[11px] text-slate-300/80">
                  IDW + spread
                </div>
              </div>
            </div>

            {/* Dual Index: India NAQI & US EPA AQI */}
            <div className="mt-4 flex items-stretch justify-between gap-4 border-t border-white/[0.08] pt-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-slate-300">
                  <Gauge
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-slate-300"
                  />
                  <span>India NAQI</span>
                </div>
                <div className="mt-1 flex items-baseline gap-2 tabular-nums">
                  <span className="text-2xl font-semibold text-white">
                    {air?.aqi.india_naqi ?? '--'}
                  </span>
                  <span className={`truncate text-xs font-medium ${tone.text}`}>
                    {air?.aqi.india_category ?? 'Unavailable'}
                  </span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-300/90">
                  <span>{air?.aqi.india_prominent_pollutant ?? 'PM2.5'}</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {air?.aqi.india_official_compliant
                      ? 'CPCB 3+ compliant'
                      : 'Partial index'}
                  </span>
                </div>
              </div>

              <div aria-hidden="true" className="w-px bg-white/[0.08]" />

              <div className="min-w-0 flex-1 text-right">
                <div className="text-[11px] font-medium uppercase tracking-[0.08em] text-slate-300">
                  US EPA AQI (2024)
                </div>
                <div className="mt-1 flex items-baseline justify-end gap-2 tabular-nums">
                  <span className="text-2xl font-semibold text-white">
                    {air?.aqi.us_epa_aqi ?? '--'}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-[11px] text-slate-300/90">
                  {air?.aqi.us_epa_category ?? 'Unavailable'}
                </div>
              </div>
            </div>

            {air?.aqi.estimated_grap_stage &&
              air.aqi.estimated_grap_stage !== 'None' && (
                <div className="mt-3.5 flex items-center gap-2 rounded-2xl border border-rose-400/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-100">
                  <ShieldAlert
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-rose-300"
                  />
                  <span className="font-medium">
                    Est. GRAP: {air.aqi.estimated_grap_stage}
                  </span>
                </div>
              )}
          </>
        )}
      </div>

      {/* Atmospheric Wind & NASA FIRMS Thermal Summary */}
      <div className="space-y-2.5 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
          <div className="flex min-w-0 items-center gap-2 text-slate-200">
            <Wind
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-sky-400"
            />
            <span>
              {air?.wind.speed_ms != null
                ? `${air.wind.speed_ms.toFixed(1)} m/s`
                : '-- m/s'}
            </span>
            <span className="text-slate-400" aria-hidden="true">
              ·
            </span>
            <span className="inline-flex items-center gap-1 text-slate-200">
              <Navigation2
                aria-hidden="true"
                className="h-3 w-3 shrink-0 text-sky-300 transition-transform duration-300"
                style={{
                  transform: `rotate(${windToward ?? 0}deg)`,
                }}
              />
              From {compassLabel(windFrom)} (
              {windFrom != null ? `${Math.round(windFrom)}°` : '--'})
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1 text-slate-200">
            <Thermometer
              aria-hidden="true"
              className="h-3.5 w-3.5 text-slate-300"
            />
            <span>
              {air?.wind.temperature_c != null
                ? `${air.wind.temperature_c.toFixed(1)}°C`
                : '--'}
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
          <div className="flex items-center gap-2 text-slate-200">
            <Flame
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-amber-400"
            />
            <span>
              {air?.thermal_hotspots.count_50km ?? hotspots.length} hotspots
              (50 km)
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-slate-300">
            <span
              className={
                upwindHotspots.length > 0 ? 'font-medium text-rose-300' : ''
              }
            >
              {air?.thermal_hotspots.upwind_count ?? upwindHotspots.length}{' '}
              upwind
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {air?.thermal_hotspots.max_frp_mw != null
                ? `${air.thermal_hotspots.max_frp_mw} MW peak`
                : 'No active FRP'}
            </span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5 text-xs tabular-nums">
          <div className="flex items-center gap-2 text-slate-200">
            <Eye
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-sky-400"
            />
            <span>
              {mieVisibility.isClearAirBaseline
                ? '-- km visual range'
                : `${
                    mieVisibility.visualRangeKm >= 100
                      ? Math.round(mieVisibility.visualRangeKm)
                      : mieVisibility.visualRangeKm.toFixed(1)
                  } km visual range`}
            </span>
          </div>
          {onToggleSimulator && (
            <button
              type="button"
              onClick={onToggleSimulator}
              aria-pressed={simulatorOpen}
              className={`inline-flex min-h-[28px] items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium transition-colors ${
                simulatorOpen
                  ? 'border-sky-400/50 bg-sky-500/24 text-sky-100'
                  : 'border-white/[0.12] bg-white/[0.05] text-slate-200 hover:bg-white/10 hover:text-white'
              }`}
            >
              <SlidersHorizontal
                aria-hidden="true"
                className="h-3 w-3 text-sky-300"
              />
              <span>{simulatorOpen ? 'Hide Simulator' : 'Haze & Lung Lab'}</span>
            </button>
          )}
        </div>
      </div>

      {/* 48h Sparkline, Cleanest Walk Window & 6-Pollutant Snapshot */}
      {air && (
        <div className="space-y-3 border-b border-white/[0.08] px-5 py-3.5">
          {air.cleanest_window_24h && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-400/25 bg-emerald-500/[0.08] px-3 py-2 text-xs tabular-nums">
              <div className="flex min-w-0 items-center gap-2">
                <Clock
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-emerald-300"
                />
                <div className="min-w-0">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.09em] text-emerald-200/90">
                    Cleanest Walk Window (24h)
                  </div>
                  <div className="truncate text-slate-100">
                    {formatHourShort(air.cleanest_window_24h.start_time)}–
                    {formatHourShort(air.cleanest_window_24h.end_time)}{' '}
                    <span className="text-slate-300">
                      ·{' '}
                      {air.cleanest_window_24h.hours_ahead === 0
                        ? 'Now'
                        : `in ${air.cleanest_window_24h.hours_ahead}h`}
                    </span>
                  </div>
                </div>
              </div>
              <div className="shrink-0 text-right">
                <div className="font-semibold text-emerald-200">
                  {air.cleanest_window_24h.avg_pm25_ug_m3.toFixed(1)}
                </div>
                <div className="text-[10px] text-emerald-200/75">µg/m³</div>
              </div>
            </div>
          )}

          {air.pm25_trend_48h && air.pm25_trend_48h.length >= 2 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                <span className="brisa-section-label">48h PM2.5 Trend</span>
                <span className="text-slate-300">
                  {Math.min(
                    ...air.pm25_trend_48h.map((p) => p.pm25_ug_m3),
                  ).toFixed(0)}
                  –
                  {Math.max(
                    ...air.pm25_trend_48h.map((p) => p.pm25_ug_m3),
                  ).toFixed(0)}{' '}
                  µg/m³
                </span>
              </div>
              <TrendSparkline48h
                points={air.pm25_trend_48h}
                cleanestWindow={air.cleanest_window_24h}
              />
            </div>
          )}

          {air.pollutants && (
            <div className="space-y-1.5">
              <div className="brisa-section-label">6-Pollutant Snapshot</div>
              <div className="grid grid-cols-3 gap-px overflow-hidden rounded-2xl border border-white/[0.08] bg-white/[0.08] tabular-nums">
                {(
                  [
                    {
                      key: 'PM2.5',
                      value: air.pollutants.pm25_ug_m3,
                      decimals: 1,
                      unit: 'µg/m³',
                    },
                    {
                      key: 'PM10',
                      value: air.pollutants.pm10_ug_m3,
                      decimals: 1,
                      unit: 'µg/m³',
                    },
                    {
                      key: 'O₃',
                      value: air.pollutants.o3_ug_m3,
                      decimals: 1,
                      unit: 'µg/m³',
                    },
                    {
                      key: 'NO₂',
                      value: air.pollutants.no2_ug_m3,
                      decimals: 1,
                      unit: 'µg/m³',
                    },
                    {
                      key: 'SO₂',
                      value: air.pollutants.so2_ug_m3,
                      decimals: 1,
                      unit: 'µg/m³',
                    },
                    {
                      key: 'CO',
                      value: air.pollutants.co_mg_m3,
                      decimals: 2,
                      unit: 'mg/m³',
                    },
                  ] as const
                ).map((item) => (
                  <div
                    key={item.key}
                    className="bg-[#080d18]/95 px-2.5 py-1.5"
                  >
                    <div className="text-[10px] font-medium text-slate-400">
                      {item.key}
                    </div>
                    <div className="mt-0.5 text-xs font-semibold text-slate-100">
                      {item.value != null ? item.value.toFixed(item.decimals) : '--'}{' '}
                      <span className="text-[10px] font-normal text-slate-400">
                        {item.unit}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Verified Multilingual Advisory Engine */}
      <div className="space-y-3 border-b border-white/[0.08] px-5 py-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <ShieldCheck
              aria-hidden="true"
              className="h-3.5 w-3.5 text-sky-400"
            />
            <h2
              title={BRAND.advisoryEngineName}
              className="brisa-section-label"
            >
              {BRAND.advisoryPanelTitle}
            </h2>
          </div>

          {advisory && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                advisory.generation_mode === 'llm_verified'
                  ? 'border-emerald-400/35 bg-emerald-400/12 text-emerald-200'
                  : 'border-white/[0.12] bg-white/[0.05] text-slate-300'
              }`}
            >
              {advisory.generation_mode === 'llm_verified'
                ? 'Slot-Verified AI'
                : 'Deterministic Fact-Graph'}
            </span>
          )}
        </div>

        <div
          role="tablist"
          aria-label="Advisory language"
          className="brisa-segmented grid grid-cols-4 gap-0.5"
        >
          {ADVISORY_LANGUAGES.map((lang) => {
            const active = advisoryLanguage === lang.id
            return (
              <button
                key={lang.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onAdvisoryLanguageChange(lang.id)}
                className={`brisa-segmented-btn px-2 py-1.5 text-[11px] leading-tight ${
                  active
                    ? 'border-sky-400/45 bg-sky-500/24 text-sky-100'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                {lang.label}
              </button>
            )
          })}
        </div>

        <div aria-live="polite">
          {advisoryLoading && !advisory ? (
            <div className="animate-pulse space-y-2 py-1" aria-busy="true">
              <div className="h-3.5 w-3/4 rounded bg-white/10" />
              <div className="h-10 w-full rounded bg-white/[0.06]" />
            </div>
          ) : advisoryError ? (
            <p className="text-xs leading-relaxed text-rose-200/95">
              Advisory unavailable: {advisoryError}
            </p>
          ) : advisory ? (
            <div
              className={`space-y-2 transition-opacity ${
                advisoryLoading ? 'opacity-60' : 'opacity-100'
              }`}
            >
              <p className="text-[13px] font-semibold leading-snug text-white">
                {advisory.headline}
              </p>
              <p className="text-xs leading-relaxed text-slate-200/90">
                {advisory.advisory}
              </p>
              <ul className="space-y-1.5 pt-0.5">
                {advisory.actions.map((action, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-2 text-xs leading-snug text-slate-200"
                  >
                    <span
                      aria-hidden="true"
                      className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400/85"
                    />
                    <span>{action}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-slate-300/85">
              Waiting for air-quality reading…
            </p>
          )}
        </div>
      </div>

      {/* Wind-Aware IDW Provenance & Station Weights */}
      <div className="px-5 py-4">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <h2 className="brisa-section-label">Station Weight Provenance</h2>
          <span className="tabular-nums text-[11px] text-slate-300">
            {usedStations.length} active ·{' '}
            {excludedStations.length + spikeRejections.length} filtered
          </span>
        </div>

        {chartData.length > 0 && (
          <div className="mb-3 space-y-1.5">
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 rounded-full bg-sky-400"
                />
                Upwind ±60°
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 rounded-full bg-teal-400/80"
                />
                Crosswind / Downwind
              </span>
            </div>

            <div className="h-32 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={chartData}
                  layout="vertical"
                  margin={{ top: 2, right: 38, left: 0, bottom: 2 }}
                >
                  <XAxis type="number" hide domain={[0, 100]} />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={96}
                    tick={{ fill: '#e2e8f0', fontSize: 10.5 }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: 'rgba(255,255,255,0.05)' }}
                    contentStyle={{
                      backgroundColor: 'rgba(9, 13, 22, 0.96)',
                      border: '1px solid rgba(255,255,255,0.14)',
                      borderRadius: '12px',
                      fontSize: '11px',
                      color: '#f1f5f9',
                    }}
                    formatter={(value: number, _name, item) => [
                      `${value}% (${item.payload.pm25} µg/m³)`,
                      item.payload.fullName,
                    ]}
                    labelFormatter={() => ''}
                  />
                  <Bar dataKey="sharePct" radius={[0, 6, 6, 0]} barSize={10}>
                    {chartData.map((entry, idx) => (
                      <Cell
                        key={idx}
                        fill={entry.upwind ? '#38bdf8' : '#2dd4bf'}
                        fillOpacity={entry.upwind ? 0.92 : 0.72}
                      />
                    ))}
                    <LabelList
                      dataKey="sharePct"
                      position="right"
                      formatter={(val: number) => `${val}%`}
                      style={{
                        fill: '#e2e8f0',
                        fontSize: 10.5,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    />
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        )}

        {/* Active contributing stations + crossed-out exclusions */}
        <div className="divide-y divide-white/[0.06]">
          {usedStations.map((s) => {
            const upwind =
              s.lat != null && s.lon != null && air
                ? isWithinUpwindCone(
                    air.coordinates.lat,
                    air.coordinates.lon,
                    s.lat,
                    s.lon,
                    windFrom,
                    60,
                  )
                : false
            return (
              <div
                key={s.station_id}
                className="flex items-center justify-between gap-2 py-2 text-xs first:pt-0 last:pb-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium text-slate-100">
                      {s.station_name}
                    </span>
                    {upwind && (
                      <span className="shrink-0 rounded-full border border-sky-400/45 bg-sky-400/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-sky-200">
                        UPWIND
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 tabular-nums text-[11px] text-slate-300/85">
                    {s.distance_km.toFixed(1)} km · {s.age_hours.toFixed(1)}h
                    ago · w={s.weight.toFixed(4)}
                  </div>
                </div>
                <div className="shrink-0 text-right tabular-nums">
                  <div className="font-semibold text-white">
                    {s.pm25_ug_m3.toFixed(1)}
                  </div>
                  <div className="text-[11px] font-medium text-sky-300">
                    {(s.weight_share * 100).toFixed(1)}%
                  </div>
                </div>
              </div>
            )
          })}

          {spikeRejections.map((s) => (
            <div
              key={s.station_id}
              className="flex items-center justify-between gap-2 py-2 text-xs text-rose-200/95 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <Ban
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-rose-400"
                  />
                  <span className="truncate line-through decoration-rose-400">
                    {s.station_name}
                  </span>
                </div>
                <div className="mt-0.5 text-[11px] text-rose-200/85">
                  {formatRejectionReason(s.reason)} · {s.distance_km.toFixed(1)}{' '}
                  km
                </div>
              </div>
              <div className="shrink-0 text-right tabular-nums">
                <div className="text-rose-200 line-through decoration-rose-400">
                  {s.pm25_ug_m3.toFixed(1)}
                </div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-rose-300">
                  Spike
                </div>
              </div>
            </div>
          ))}

          {excludedStations.map((s) => (
            <div
              key={s.station_id}
              className="flex items-center justify-between gap-2 py-2 text-xs text-slate-300 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <Ban
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-slate-300/80"
                  />
                  <span className="truncate line-through decoration-slate-400">
                    {s.station_name}
                  </span>
                </div>
                <div className="mt-0.5 tabular-nums text-[11px] text-slate-300/80">
                  {formatRejectionReason(s.reason)} · {s.age_hours.toFixed(1)}h
                  old
                </div>
              </div>
              <div className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-300/85">
                Excluded
              </div>
            </div>
          ))}

          {!isInitialSkeleton && air == null && (
            <div className="py-2 text-xs text-rose-200/95">
              Live telemetry unavailable. Start the backend or switch to Auto
              or Sample Fallback.
            </div>
          )}

          {air != null &&
            usedStations.length === 0 &&
            excludedStations.length === 0 &&
            spikeRejections.length === 0 && (
              <div className="py-2 text-xs text-slate-300">
                {air.source_type === 'regional_estimate'
                  ? 'No nearby OpenAQ ground stations within 25 km; using Open-Meteo regional estimate.'
                  : 'No nearby OpenAQ ground stations or regional PM2.5 estimate available.'}
              </div>
            )}
        </div>
      </div>
    </aside>
  )
}
