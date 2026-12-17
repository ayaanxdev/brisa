import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Ban,
  Check,
  Crosshair,
  Eye,
  Flame,
  MapPin,
  Play,
  RefreshCw,
  Terminal,
  Wind,
} from 'lucide-react'
import { AirTelemetryPanel } from './components/AirTelemetryPanel'
import { BrisaMap } from './components/BrisaMap'
import { EvalLabDrawer } from './components/EvalLabDrawer'
import { ExposureSimulatorPanel } from './components/ExposureSimulatorPanel'
import { BRAND } from './config/brand'
import { VERIFIED_CLAINGUARD_EVAL_SUMMARY } from './data/claimguardEval'
import { CITY_PRESETS, CRISIS_PRESETS } from './data/samples'
import {
  pingBackendHealth,
  queryAirAdvisory,
  queryBrisaLocation,
  queryClaimGuardEvalSummary,
} from './lib/api'
import { computeMieVisibility } from './lib/exposurePhysics'
import { haversineKm } from './lib/geo'
import type {
  AdvisoryLanguage,
  AirAdvisoryResponse,
  ClaimGuardEvalSummary,
  CrisisPresetId,
  CurrentAirResponse,
  DataSourceMode,
  EndpointTelemetry,
  HealthResponse,
  HotspotsResponse,
} from './types/air'

function getAdvisoryRequestKey(
  air: CurrentAirResponse | null,
  language: AdvisoryLanguage,
  mode: DataSourceMode,
): string | null {
  if (!air) return null
  return JSON.stringify({
    lat: air.coordinates.lat,
    lon: air.coordinates.lon,
    source_type: air.source_type,
    pm25: air.pm25_ug_m3,
    naqi: air.aqi.india_naqi,
    epa: air.aqi.us_epa_aqi,
    windSpeed: air.wind.speed_ms,
    windDeg: air.wind.from_deg,
    upwind: air.thermal_hotspots.upwind_count,
    stations: air.provenance.used_stations.length,
    language,
    mode,
  })
}

export function App() {
  const defaultCity = CITY_PRESETS[0]
  const [target, setTarget] = useState<{
    lat: number
    lon: number
    zoom?: number
  }>({
    lat: defaultCity.lat,
    lon: defaultCity.lon,
    zoom: defaultCity.zoom,
  })
  const [mode, setMode] = useState<DataSourceMode>('auto')
  const [activePresetId, setActivePresetId] = useState<CrisisPresetId | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [simulatorOpen, setSimulatorOpen] = useState(false)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [copiedCoords, setCopiedCoords] = useState(false)
  const [mapStyleStatus, setMapStyleStatus] = useState<'openfreemap' | 'fallback'>(
    'openfreemap',
  )

  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [air, setAir] = useState<CurrentAirResponse | null>(null)
  const [hotspots, setHotspots] = useState<HotspotsResponse | null>(null)
  const [telemetries, setTelemetries] = useState<EndpointTelemetry[]>([])
  const [isSampleFallback, setIsSampleFallback] = useState(false)
  const [liveError, setLiveError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [wakingApi, setWakingApi] = useState(false)
  const [backendReady, setBackendReady] = useState(false)
  const warmupRetriedRef = useRef(false)
  const [evalSummary, setEvalSummary] = useState<ClaimGuardEvalSummary>(
    VERIFIED_CLAINGUARD_EVAL_SUMMARY,
  )
  const [evalSummarySource, setEvalSummarySource] = useState<'live' | 'snapshot'>(
    'snapshot',
  )
  const [advisoryLanguage, setAdvisoryLanguage] = useState<AdvisoryLanguage>('en')
  const [advisoryState, setAdvisoryState] = useState<{
    key: string
    data: AirAdvisoryResponse
  } | null>(null)
  const [advisoryLoading, setAdvisoryLoading] = useState(false)
  const [advisoryErrorState, setAdvisoryErrorState] = useState<{
    key: string
    message: string
  } | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const runQuery = useCallback(
    async (
      lat: number,
      lon: number,
      activeMode: DataSourceMode,
      presetId: CrisisPresetId | null,
    ) => {
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      setLoading(true)
      try {
        const res = await queryBrisaLocation(
          lat,
          lon,
          activeMode,
          controller.signal,
          presetId,
        )
        if (controller.signal.aborted) return
        setHealth(res.health)
        setAir(res.air)
        setHotspots(res.hotspots)
        setTelemetries(res.telemetries)
        setIsSampleFallback(res.isSampleFallback)
        setLiveError(res.liveError)
      } catch (err) {
        if (controller.signal.aborted) return
        const message = err instanceof Error ? err.message : 'Request failed'
        setHealth(null)
        setAir(null)
        setHotspots(null)
        setTelemetries([])
        setIsSampleFallback(false)
        setLiveError(message)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    const controller = new AbortController()
    void pingBackendHealth(controller.signal).then((res) => {
      if (!controller.signal.aborted && res?.status === 'ok') {
        setBackendReady(true)
      }
    })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (
      !backendReady ||
      warmupRetriedRef.current ||
      loading ||
      mode === 'sample' ||
      activePresetId !== null
    ) {
      return
    }
    if (liveError !== null || isSampleFallback) {
      warmupRetriedRef.current = true
      void runQuery(target.lat, target.lon, mode, null)
    }
  }, [
    backendReady,
    loading,
    mode,
    activePresetId,
    liveError,
    isSampleFallback,
    target.lat,
    target.lon,
    runQuery,
  ])

  useEffect(() => {
    if (!loading || mode === 'sample') {
      setWakingApi(false)
      return
    }
    const timerId = window.setTimeout(() => {
      setWakingApi(true)
    }, 3_000)
    return () => window.clearTimeout(timerId)
  }, [loading, mode])

  useEffect(() => {
    void runQuery(target.lat, target.lon, mode, activePresetId)
  }, [target.lat, target.lon, mode, activePresetId, runQuery])

  useEffect(() => {
    if (mode === 'sample') {
      setEvalSummary(VERIFIED_CLAINGUARD_EVAL_SUMMARY)
      setEvalSummarySource('snapshot')
      return
    }
    const controller = new AbortController()
    void queryClaimGuardEvalSummary(controller.signal).then((summary) => {
      if (controller.signal.aborted) return
      if (summary) {
        setEvalSummary(summary)
        setEvalSummarySource('live')
      } else {
        setEvalSummary(VERIFIED_CLAINGUARD_EVAL_SUMMARY)
        setEvalSummarySource('snapshot')
      }
    })
    return () => controller.abort()
  }, [mode, drawerOpen])

  const airRef = useRef(air)
  airRef.current = air
  const activeAdvisoryKey = getAdvisoryRequestKey(air, advisoryLanguage, mode)

  useEffect(() => {
    const currentAir = airRef.current
    if (!currentAir || !activeAdvisoryKey) {
      setAdvisoryState(null)
      setAdvisoryErrorState(null)
      setAdvisoryLoading(false)
      return
    }
    const controller = new AbortController()
    setAdvisoryErrorState(null)
    setAdvisoryLoading(true)
    void queryAirAdvisory(currentAir, advisoryLanguage, mode, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setAdvisoryState({ key: activeAdvisoryKey, data: res })
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setAdvisoryState(null)
          setAdvisoryErrorState({
            key: activeAdvisoryKey,
            message:
              err instanceof Error ? err.message : 'Advisory request failed',
          })
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setAdvisoryLoading(false)
        }
      })
    return () => controller.abort()
  }, [activeAdvisoryKey, advisoryLanguage, mode])

  const visibleAdvisory =
    advisoryState && activeAdvisoryKey && advisoryState.key === activeAdvisoryKey
      ? advisoryState.data
      : null
  const visibleAdvisoryError =
    advisoryErrorState &&
    activeAdvisoryKey &&
    advisoryErrorState.key === activeAdvisoryKey
      ? advisoryErrorState.message
      : null

  const handleSelectCity = (cityId: 'bengaluru' | 'delhi') => {
    const preset = CITY_PRESETS.find((c) => c.id === cityId)
    if (!preset) return
    setActivePresetId(null)
    setTarget({ lat: preset.lat, lon: preset.lon, zoom: preset.zoom })
  }

  const handleModeChange = (nextMode: DataSourceMode) => {
    if (nextMode !== 'sample') {
      setActivePresetId(null)
      setIsSampleFallback(false)
    }
    setMode(nextMode)
  }

  const handleSelectCrisisPreset = (presetId: CrisisPresetId) => {
    const preset = CRISIS_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    setActivePresetId(preset.id)
    setMode('sample')
    setTarget({ lat: preset.lat, lon: preset.lon, zoom: preset.zoom })
  }

  const handleMapClick = useCallback((lat: number, lon: number) => {
    const rLat = Number(lat.toFixed(4))
    const rLon = Number(lon.toFixed(4))
    setActivePresetId((prev) => {
      if (!prev) return null
      const preset = CRISIS_PRESETS.find((p) => p.id === prev)
      if (!preset) return null
      return haversineKm(rLat, rLon, preset.lat, preset.lon) <= 55 ? prev : null
    })
    setTarget({
      lat: rLat,
      lon: rLon,
    })
  }, [])

  const handleCopyCoords = async () => {
    try {
      await navigator.clipboard.writeText(
        `${target.lat.toFixed(4)}, ${target.lon.toFixed(4)}`,
      )
      setCopiedCoords(true)
      window.setTimeout(() => setCopiedCoords(false), 1400)
    } catch {
      // Clipboard may be unavailable
    }
  }

  const primaryLatency = telemetries[0]?.latencyMs
  const rightDrawerOpen = drawerOpen || simulatorOpen
  const liveVisibility = computeMieVisibility(air?.pm25_ug_m3, air?.pm10_ug_m3)
  const activePreset =
    mode === 'sample' && activePresetId
      ? CRISIS_PRESETS.find((p) => p.id === activePresetId) ?? null
      : null
  const activeSampleLabel = activePreset
    ? `${BRAND.stressLabShortTitle}: ${activePreset.shortName}`
    : null

  const toggleEvalDrawer = () => {
    setDrawerOpen((prev) => {
      const next = !prev
      if (next) setSimulatorOpen(false)
      return next
    })
  }

  const toggleSimulator = () => {
    setSimulatorOpen((prev) => {
      const next = !prev
      if (next) setDrawerOpen(false)
      return next
    })
  }

  return (
    <main className="relative h-screen w-screen overflow-hidden select-none">
      {/* Full-bleed MapLibre GL JS Canvas */}
      <BrisaMap
        target={target}
        air={air}
        hotspots={hotspots?.hotspots ?? []}
        drawerOpen={rightDrawerOpen}
        panelCollapsed={panelCollapsed}
        onSelectCoord={handleMapClick}
        onRefreshTarget={() =>
          void runQuery(target.lat, target.lon, mode, activePresetId)
        }
        onMapStyleStatus={setMapStyleStatus}
      />

      {/* Non-overlapping Spatial Shell: Top bar + flexible panels row */}
      <div className="pointer-events-none fixed inset-0 z-10 flex flex-col gap-3 p-4">
        {/* Top Floating Spatial Pill Bar */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3">
          <div className="glass-pill pointer-events-auto flex items-center gap-3 rounded-full px-4 py-1.5">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/40">
                <Wind className="h-3.5 w-3.5" />
              </span>
              <h1 className="text-sm font-semibold tracking-tight text-white">
                {BRAND.name}
              </h1>
            </div>

            <div className="h-4 w-px bg-white/12" />

            {/* Quick Jump City Pills */}
            <nav className="flex items-center gap-1" aria-label="City presets">
              {CITY_PRESETS.map((city) => {
                const isNear =
                  Math.abs(target.lat - city.lat) < 0.08 &&
                  Math.abs(target.lon - city.lon) < 0.08
                return (
                  <button
                    key={city.id}
                    type="button"
                    onClick={() => handleSelectCity(city.id)}
                    className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      isNear
                        ? 'bg-sky-500/25 text-sky-100 border border-sky-400/45'
                        : 'text-slate-200 hover:bg-white/[0.08] hover:text-white'
                    }`}
                  >
                    <MapPin className="h-3 w-3" />
                    {city.name}
                  </button>
                )
              })}
            </nav>

            <div className="hidden h-4 w-px bg-white/12 sm:block" />

            <button
              type="button"
              onClick={handleCopyCoords}
              title="Copy queried coordinates"
              className="hidden items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] text-slate-200 tabular-nums transition-colors hover:bg-white/[0.08] sm:inline-flex"
            >
              {copiedCoords ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Crosshair className="h-3.5 w-3.5 text-sky-400" />
              )}
              <span>
                {target.lat.toFixed(4)}, {target.lon.toFixed(4)}
              </span>
            </button>
          </div>

          {/* Quick Atmospheric Stress-Test Lab Pill Strip */}
          <div
            className="glass-pill pointer-events-auto hidden flex-wrap items-center gap-1 rounded-full px-2.5 py-1 md:flex"
            role="group"
            aria-label={BRAND.stressLabTitle}
          >
            <span className="inline-flex items-center gap-1 pl-1 pr-1.5 text-[10px] font-semibold uppercase tracking-[0.11em] text-slate-300">
              <Play className="h-3 w-3 text-sky-400" />
              {BRAND.stressLabShortTitle}
            </span>
            {CRISIS_PRESETS.map((preset) => {
              const active = mode === 'sample' && activePresetId === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => handleSelectCrisisPreset(preset.id)}
                  title={`${preset.name} — ${preset.summary}`}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border border-sky-400/45 bg-sky-500/25 text-sky-100'
                      : 'text-slate-200 hover:bg-white/[0.08] hover:text-white'
                  }`}
                >
                  {preset.shortName}
                </button>
              )
            })}
            {mode === 'sample' && (
              <>
                <span className="mx-0.5 h-3.5 w-px bg-white/12" />
                <button
                  type="button"
                  onClick={() => handleModeChange('auto')}
                  title="Exit sample replay and restore live queries"
                  className="rounded-full px-2.5 py-1 text-[11px] font-medium text-emerald-200 transition-colors hover:bg-emerald-500/18 hover:text-emerald-100"
                >
                  Live
                </button>
              </>
            )}
          </div>

          {/* Right Controls: Refresh & Collapsible Labs */}
          <div className="pointer-events-auto flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void runQuery(target.lat, target.lon, mode, activePresetId)
              }
              className="glass-pill flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-100 transition-colors hover:bg-white/10 hover:text-white"
              aria-label="Refresh air quality query"
              title="Refresh air quality query"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              />
            </button>

            <button
              type="button"
              aria-expanded={simulatorOpen}
              onClick={toggleSimulator}
              className={`glass-pill inline-flex items-center gap-1.5 sm:gap-2 rounded-full px-3 py-1.5 sm:px-4 text-xs font-medium transition-colors ${
                simulatorOpen
                  ? 'border-sky-400/50 bg-sky-500/22 text-sky-100'
                  : 'text-slate-100 hover:bg-white/10 hover:text-white'
              }`}
            >
              <Eye className="h-3.5 w-3.5 shrink-0 text-sky-400" />
              <span className="sm:hidden">Haze Lab</span>
              <span className="hidden sm:inline">Haze &amp; Lung Lab</span>
              <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[10px] font-semibold text-slate-200 tabular-nums">
                {air?.pm25_ug_m3 != null
                  ? `${liveVisibility.visualRangeKm >= 100 ? Math.round(liveVisibility.visualRangeKm) : liveVisibility.visualRangeKm.toFixed(1)} km`
                  : 'Sim'}
              </span>
            </button>

            <button
              type="button"
              aria-expanded={drawerOpen}
              onClick={toggleEvalDrawer}
              className={`glass-pill inline-flex items-center gap-1.5 sm:gap-2 rounded-full px-3 py-1.5 sm:px-4 text-xs font-medium transition-colors ${
                drawerOpen
                  ? 'border-sky-400/50 bg-sky-500/22 text-sky-100'
                  : 'text-slate-100 hover:bg-white/10 hover:text-white'
              }`}
            >
              <Terminal className="h-3.5 w-3.5 shrink-0 text-sky-400" />
              <span className="sm:hidden">Eval Lab</span>
              <span className="hidden sm:inline">API &amp; Eval Lab</span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums ${
                  isSampleFallback
                    ? 'bg-amber-400/22 text-amber-100'
                    : 'bg-emerald-400/22 text-emerald-200'
                }`}
              >
                {activePreset
                  ? 'Replay'
                  : isSampleFallback
                    ? 'Sample'
                    : primaryLatency != null
                      ? `${primaryLatency}ms`
                      : 'Live'}
              </span>
            </button>
          </div>
        </header>

        {wakingApi && mode !== 'sample' && (
          <div className="pointer-events-none flex justify-center">
            <div
              role="status"
              aria-live="polite"
              className="glass-pill inline-flex items-center gap-2 rounded-full px-3.5 py-1 text-[11px] font-medium text-sky-100"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" />
              <span>Waking live API...</span>
            </div>
          </div>
        )}

        {/* Panels Row: Left Telemetry + Right Eval/Exposure Drawer (responsive non-overlapping) */}
        <div className="relative flex min-h-0 flex-1 items-start justify-between gap-4">
          <div
            className={`h-full min-h-0 flex-col items-start ${
              rightDrawerOpen ? 'hidden lg:flex' : 'flex'
            }`}
          >
            <AirTelemetryPanel
              air={air}
              hotspots={hotspots?.hotspots ?? []}
              loading={loading}
              isSampleFallback={isSampleFallback}
              sampleLabel={activeSampleLabel}
              collapsed={panelCollapsed}
              onToggleCollapse={() => setPanelCollapsed((prev) => !prev)}
              advisory={visibleAdvisory}
              advisoryLoading={advisoryLoading}
              advisoryError={visibleAdvisoryError}
              advisoryLanguage={advisoryLanguage}
              onAdvisoryLanguageChange={setAdvisoryLanguage}
              simulatorOpen={simulatorOpen}
              onToggleSimulator={toggleSimulator}
            />
          </div>

          <div className="ml-auto flex h-full min-h-0 flex-col items-end justify-between">
            <ExposureSimulatorPanel
              open={simulatorOpen}
              onClose={() => setSimulatorOpen(false)}
              pm25={air?.pm25_ug_m3 ?? null}
              pm10={air?.pm10_ug_m3 ?? null}
              windSpeedMs={air?.wind.speed_ms ?? null}
              isSampleFallback={isSampleFallback}
              sampleLabel={activeSampleLabel}
              locationLabel={
                air
                  ? `${air.coordinates.lat.toFixed(4)}, ${air.coordinates.lon.toFixed(4)}`
                  : `${target.lat.toFixed(4)}, ${target.lon.toFixed(4)} · no live reading`
              }
            />

            <EvalLabDrawer
              open={drawerOpen}
              onClose={() => setDrawerOpen(false)}
              mode={mode}
              onModeChange={handleModeChange}
              activePresetId={activePresetId}
              onSelectPreset={handleSelectCrisisPreset}
              evalSummary={evalSummary}
              evalSummarySource={evalSummarySource}
              isSampleFallback={isSampleFallback}
              mapStyleStatus={mapStyleStatus}
              telemetries={telemetries}
              health={health}
              air={air}
              hotspots={hotspots}
              liveError={liveError}
            />

            {/* Minimal Spatial Legend Pill (bottom-right above attribution, hidden when drawer open) */}
            {!rightDrawerOpen && (
              <div className="glass-pill mt-auto mb-10 mr-10 hidden items-center gap-3 rounded-full px-3.5 py-1.5 text-[11px] text-slate-200 xl:inline-flex">
                <span className="inline-flex items-center gap-1.5">
                  <Wind className="h-3 w-3 text-sky-300" />
                  Upwind ±60°
                </span>
                <span className="h-3 w-px bg-white/12" />
                <span className="inline-flex items-center gap-1.5">
                  <Ban className="h-3 w-3 text-rose-400" />
                  Spike / &gt;6h Stale
                </span>
                <span className="h-3 w-px bg-white/12" />
                <span className="inline-flex items-center gap-1.5">
                  <Flame className="h-3 w-3 text-amber-300" />
                  FIRMS Plume
                </span>
                <span className="h-3 w-px bg-white/12" />
                <span className="text-slate-300">Click map to query</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}

export default App
