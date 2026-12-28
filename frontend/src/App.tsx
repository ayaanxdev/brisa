import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Ban,
  Check,
  Crosshair,
  Eye,
  Flame,
  MapPin,
  RefreshCw,
  Route,
  Terminal,
  Wind,
} from 'lucide-react'
import { AirTelemetryPanel } from './components/AirTelemetryPanel'
import { BrisaMap } from './components/BrisaMap'
import { CleanRoutePanel, type RouteEndpoint } from './components/CleanRoutePanel'
import { EvalLabDrawer } from './components/EvalLabDrawer'
import { ExposureSimulatorPanel } from './components/ExposureSimulatorPanel'
import { BRAND } from './config/brand'
import { VERIFIED_CLAINGUARD_EVAL_SUMMARY } from './data/claimguardEval'
import { CITY_PRESETS, CRISIS_PRESETS } from './data/samples'
import {
  loadSwrSnapshot,
  pingBackendHealth,
  queryAirAdvisory,
  queryBrisaLocation,
  queryClaimGuardEvalSummary,
  queryRouteComparison,
} from './lib/api'
import { computeMieVisibility } from './lib/exposurePhysics'
import { coordsMatchWithin, haversineKm, normalizeLon } from './lib/geo'
import {
  loadPinnedPlaces,
  MAX_PINNED_PLACES,
  savePinnedPlaces,
} from './lib/pinnedPlaces'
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
  PinnedPlace,
  RouteComparisonResponse,
  TravelMode,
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

function getRouteComparisonKey(
  origin: RouteEndpoint | null,
  destination: RouteEndpoint | null,
  travelMode: TravelMode,
  mode: DataSourceMode,
  presetId: CrisisPresetId | null,
): string | null {
  if (!origin || !destination) return null
  return JSON.stringify({
    oLat: origin.lat,
    oLon: origin.lon,
    dLat: destination.lat,
    dLon: destination.lon,
    travelMode,
    mode,
    presetId,
  })
}

const ALLOWED_LANGUAGES = new Set<AdvisoryLanguage>(['en', 'hi', 'hinglish', 'kn'])
const ALLOWED_PRESET_IDS = new Set<CrisisPresetId>(
  CRISIS_PRESETS.map((p) => p.id),
)

function parseBoundedNumber(
  raw: string | null,
  min: number,
  max: number,
): number | null {
  if (raw == null || !raw.trim()) return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return null
  return Number(Math.min(max, Math.max(min, parsed)).toFixed(4))
}

function readInitialAppState() {
  const defaultCity = CITY_PRESETS[0]
  if (typeof window === 'undefined') {
    return {
      target: { lat: defaultCity.lat, lon: defaultCity.lon, zoom: defaultCity.zoom, seq: 0 },
      mode: 'auto' as DataSourceMode,
      presetId: null as CrisisPresetId | null,
      lang: 'en' as AdvisoryLanguage,
      air: null as CurrentAirResponse | null,
      hotspots: null as HotspotsResponse | null,
      swrHydrated: false,
    }
  }

  const params = new URLSearchParams(window.location.search)
  const rawPreset = params.get('preset')?.trim() ?? ''
  const presetId = ALLOWED_PRESET_IDS.has(rawPreset as CrisisPresetId)
    ? (rawPreset as CrisisPresetId)
    : null
  const presetObj = presetId
    ? CRISIS_PRESETS.find((p) => p.id === presetId) ?? null
    : null

  const rawLang = params.get('lang')?.trim() ?? ''
  const lang = ALLOWED_LANGUAGES.has(rawLang as AdvisoryLanguage)
    ? (rawLang as AdvisoryLanguage)
    : 'en'

  const parsedLat = parseBoundedNumber(params.get('lat'), -90, 90)
  const parsedLon = parseBoundedNumber(params.get('lon'), -180, 180)
  const hasExplicitCoords = parsedLat != null && parsedLon != null

  if (presetObj) {
    return {
      target: {
        lat: hasExplicitCoords ? parsedLat : presetObj.lat,
        lon: hasExplicitCoords ? parsedLon : presetObj.lon,
        zoom: presetObj.zoom,
        seq: 0,
      },
      mode: 'sample' as DataSourceMode,
      presetId: presetObj.id,
      lang,
      air: null as CurrentAirResponse | null,
      hotspots: null as HotspotsResponse | null,
      swrHydrated: false,
    }
  }

  const swr = loadSwrSnapshot()
  if (hasExplicitCoords) {
    const swrMatches =
      swr != null &&
      coordsMatchWithin(
        swr.air.coordinates,
        { lat: parsedLat, lon: parsedLon },
        0.05,
      )
    return {
      target: { lat: parsedLat, lon: parsedLon, zoom: defaultCity.zoom, seq: 0 },
      mode: 'auto' as DataSourceMode,
      presetId: null as CrisisPresetId | null,
      lang,
      air: swrMatches ? swr.air : null,
      hotspots: swrMatches ? swr.hotspots : null,
      swrHydrated: swrMatches,
    }
  }

  if (swr) {
    return {
      target: {
        lat: Number(swr.air.coordinates.lat.toFixed(4)),
        lon: Number(swr.air.coordinates.lon.toFixed(4)),
        zoom: defaultCity.zoom,
        seq: 0,
      },
      mode: 'auto' as DataSourceMode,
      presetId: null as CrisisPresetId | null,
      lang,
      air: swr.air,
      hotspots: swr.hotspots,
      swrHydrated: true,
    }
  }

  return {
    target: { lat: defaultCity.lat, lon: defaultCity.lon, zoom: defaultCity.zoom, seq: 0 },
    mode: 'auto' as DataSourceMode,
    presetId: null as CrisisPresetId | null,
    lang,
    air: null as CurrentAirResponse | null,
    hotspots: null as HotspotsResponse | null,
    swrHydrated: false,
  }
}

export function App() {
  const [initialState] = useState(readInitialAppState)
  const [target, setTarget] = useState<{
    lat: number
    lon: number
    zoom?: number
    seq?: number
  }>(initialState.target)
  const [mode, setMode] = useState<DataSourceMode>(initialState.mode)
  const [activePresetId, setActivePresetId] = useState<CrisisPresetId | null>(
    initialState.presetId,
  )
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [simulatorOpen, setSimulatorOpen] = useState(false)
  const [routePanelOpen, setRoutePanelOpen] = useState(false)
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const [pinnedPlaces, setPinnedPlaces] = useState<PinnedPlace[]>(() =>
    loadPinnedPlaces(),
  )
  const pinnedPlacesRef = useRef<PinnedPlace[]>(pinnedPlaces)
  pinnedPlacesRef.current = pinnedPlaces
  const [travelMode, setTravelMode] = useState<TravelMode>('foot')
  const [routeOrigin, setRouteOrigin] = useState<RouteEndpoint | null>(null)
  const [routeDestination, setRouteDestination] = useState<RouteEndpoint | null>(null)
  const [pickingEndpoint, setPickingEndpoint] = useState<
    'origin' | 'destination' | null
  >(null)
  const [routeState, setRouteState] = useState<{
    key: string
    data: RouteComparisonResponse
    simulated: boolean
  } | null>(null)
  const [selectedRouteState, setSelectedRouteState] = useState<{
    key: string
    routeId: string
  } | null>(null)
  const [routeLoading, setRouteLoading] = useState(false)
  const [routeError, setRouteError] = useState<string | null>(null)
  const routeAbortRef = useRef<AbortController | null>(null)
  const [copiedCoords, setCopiedCoords] = useState(false)
  const [mapStyleStatus, setMapStyleStatus] = useState<'openfreemap' | 'fallback'>(
    'openfreemap',
  )

  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [air, setAir] = useState<CurrentAirResponse | null>(initialState.air)
  const [hotspots, setHotspots] = useState<HotspotsResponse | null>(
    initialState.hotspots,
  )
  const [swrHydrated, setSwrHydrated] = useState(initialState.swrHydrated)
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
  const [advisoryLanguage, setAdvisoryLanguage] = useState<AdvisoryLanguage>(
    initialState.lang,
  )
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
        setSwrHydrated(false)
        setTelemetries(res.telemetries)
        setIsSampleFallback(res.isSampleFallback)
        setLiveError(res.liveError)
      } catch (err) {
        if (controller.signal.aborted) return
        const message = err instanceof Error ? err.message : 'Request failed'
        setHealth(null)
        setAir(null)
        setHotspots(null)
        setSwrHydrated(false)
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
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    url.searchParams.set('lat', target.lat.toFixed(4))
    url.searchParams.set('lon', target.lon.toFixed(4))
    url.searchParams.set('lang', advisoryLanguage)
    if (mode === 'sample' && activePresetId) {
      url.searchParams.set('preset', activePresetId)
    } else {
      url.searchParams.delete('preset')
    }
    const nextSearch = url.searchParams.toString()
    const nextRelative = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`
    const currentRelative = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (nextRelative !== currentRelative) {
      window.history.replaceState(null, '', nextRelative)
    }
  }, [target.lat, target.lon, advisoryLanguage, mode, activePresetId])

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

  const activeRouteKey = getRouteComparisonKey(
    routeOrigin,
    routeDestination,
    travelMode,
    mode,
    activePresetId,
  )
  const routeData =
    routeState && activeRouteKey && routeState.key === activeRouteKey
      ? routeState.data
      : null
  const selectedRouteId =
    selectedRouteState &&
    activeRouteKey &&
    selectedRouteState.key === activeRouteKey
      ? selectedRouteState.routeId
      : null
  const routeSimulatedFallback =
    routeState && activeRouteKey && routeState.key === activeRouteKey
      ? routeState.simulated
      : false

  const handleSelectCity = (cityId: 'bengaluru' | 'delhi') => {
    const preset = CITY_PRESETS.find((c) => c.id === cityId)
    if (!preset) return
    setActivePresetId(null)
    setRouteOrigin(null)
    setRouteDestination(null)
    setRouteState(null)
    setSelectedRouteState(null)
    setRouteError(null)
    setPickingEndpoint(null)
    setTarget((prev) => ({
      lat: preset.lat,
      lon: preset.lon,
      zoom: preset.zoom,
      seq: (prev.seq ?? 0) + 1,
    }))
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
    setRouteOrigin(null)
    setRouteDestination(null)
    setRouteState(null)
    setSelectedRouteState(null)
    setRouteError(null)
    setPickingEndpoint(null)
    setTarget((prev) => ({
      lat: preset.lat,
      lon: preset.lon,
      zoom: preset.zoom,
      seq: (prev.seq ?? 0) + 1,
    }))
  }

  const handleMapClick = useCallback((lat: number, lon: number) => {
    const rLat = Number(lat.toFixed(4))
    const rLon = Number(normalizeLon(lon).toFixed(4))
    setActivePresetId((prev) => {
      if (!prev) return null
      const preset = CRISIS_PRESETS.find((p) => p.id === prev)
      if (!preset) return null
      return haversineKm(rLat, rLon, preset.lat, preset.lon) <= 55 ? prev : null
    })
    setTarget((prev) => ({
      lat: rLat,
      lon: rLon,
      seq: (prev.seq ?? 0) + 1,
    }))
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
  const rightDrawerOpen = drawerOpen || simulatorOpen || routePanelOpen
  const anyPanelOpen = !panelCollapsed || rightDrawerOpen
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
      if (next) {
        setSimulatorOpen(false)
        setRoutePanelOpen(false)
        setPickingEndpoint(null)
      }
      return next
    })
  }

  const toggleSimulator = () => {
    setSimulatorOpen((prev) => {
      const next = !prev
      if (next) {
        setDrawerOpen(false)
        setRoutePanelOpen(false)
        setPickingEndpoint(null)
      }
      return next
    })
  }

  const toggleRoutePanel = () => {
    setRoutePanelOpen((prev) => {
      const next = !prev
      if (next) {
        setDrawerOpen(false)
        setSimulatorOpen(false)
        setRouteOrigin((curr) =>
          curr ?? {
            lat: Number(target.lat.toFixed(4)),
            lon: Number(target.lon.toFixed(4)),
            label: 'Queried Point',
          },
        )
      } else {
        setPickingEndpoint(null)
      }
      return next
    })
  }

  const handleSavePinnedPlace = useCallback(
    (label: string) => {
      const current = pinnedPlacesRef.current
      if (current.length >= MAX_PINNED_PLACES) return
      const id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const next: PinnedPlace[] = [
        ...current,
        {
          id,
          label,
          lat: Number(target.lat.toFixed(4)),
          lon: Number(normalizeLon(target.lon).toFixed(4)),
        },
      ]
      pinnedPlacesRef.current = next
      setPinnedPlaces(next)
      savePinnedPlaces(next)
    },
    [target.lat, target.lon],
  )

  const handleRemovePinnedPlace = useCallback((id: string) => {
    const next = pinnedPlacesRef.current.filter((p) => p.id !== id)
    pinnedPlacesRef.current = next
    setPinnedPlaces(next)
    savePinnedPlaces(next)
  }, [])

  const handleRestorePinnedPlace = useCallback(
    (place: PinnedPlace): 'restored' | 'limit' | 'duplicate' => {
      const current = pinnedPlacesRef.current
      if (
        current.some(
          (p) => p.id === place.id || coordsMatchWithin(p, place, 0.002),
        )
      ) {
        return 'duplicate'
      }
      if (current.length >= MAX_PINNED_PLACES) {
        return 'limit'
      }
      const next: PinnedPlace[] = [...current, place]
      pinnedPlacesRef.current = next
      setPinnedPlaces(next)
      savePinnedPlaces(next)
      return 'restored'
    },
    [],
  )

  const handlePickRouteCoord = useCallback(
    (lat: number, lon: number) => {
      const pt: RouteEndpoint = {
        lat: Number(lat.toFixed(4)),
        lon: Number(normalizeLon(lon).toFixed(4)),
      }
      if (pickingEndpoint === 'origin') {
        setRouteOrigin(pt)
      } else if (pickingEndpoint === 'destination') {
        setRouteDestination(pt)
      }
      setPickingEndpoint(null)
    },
    [pickingEndpoint],
  )

  const handleSwapEndpoints = () => {
    if (!routeOrigin || !routeDestination) return
    setRouteOrigin(routeDestination)
    setRouteDestination(routeOrigin)
    setPickingEndpoint(null)
  }

  const handleClearRoute = () => {
    routeAbortRef.current?.abort()
    setRouteDestination(null)
    setRouteState(null)
    setSelectedRouteState(null)
    setRouteError(null)
    setRouteLoading(false)
    setPickingEndpoint(null)
  }

  useEffect(() => {
    if (!routeOrigin || !routeDestination || !activeRouteKey) {
      routeAbortRef.current?.abort()
      setRouteState(null)
      setSelectedRouteState(null)
      setRouteError(null)
      setRouteLoading(false)
      return
    }

    routeAbortRef.current?.abort()
    const controller = new AbortController()
    routeAbortRef.current = controller
    const requestKey = activeRouteKey
    setRouteState(null)
    setSelectedRouteState(null)
    setRouteLoading(true)
    setRouteError(null)

    void queryRouteComparison({
      originLat: routeOrigin.lat,
      originLon: routeOrigin.lon,
      destLat: routeDestination.lat,
      destLon: routeDestination.lon,
      travelMode,
      mode,
      presetId: activePresetId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return
        setRouteState({
          key: requestKey,
          data: res.data,
          simulated: res.isSimulatedFallback,
        })
        setSelectedRouteState({
          key: requestKey,
          routeId: res.data.cleanest_route_id,
        })
        setRouteError(null)
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setRouteState(null)
        setSelectedRouteState(null)
        setRouteError(
          err instanceof Error ? err.message : 'Unable to compare routes.',
        )
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setRouteLoading(false)
        }
      })

    return () => controller.abort()
  }, [routeOrigin, routeDestination, travelMode, mode, activePresetId, activeRouteKey])

  return (
    <main className="relative h-screen w-screen overflow-hidden select-none">
      {/* Full-bleed MapLibre GL JS Canvas */}
      <BrisaMap
        target={target}
        air={air}
        hotspots={hotspots?.hotspots ?? []}
        drawerOpen={rightDrawerOpen}
        panelCollapsed={panelCollapsed}
        anyPanelOpen={anyPanelOpen}
        pinnedPlaces={pinnedPlaces}
        onSavePinnedPlace={handleSavePinnedPlace}
        onRemovePinnedPlace={handleRemovePinnedPlace}
        onRestorePinnedPlace={handleRestorePinnedPlace}
        routeData={routeData}
        isRoutingActive={routePanelOpen}
        selectedRouteId={selectedRouteId}
        onSelectRoute={(routeId) => {
          if (activeRouteKey) {
            setSelectedRouteState({ key: activeRouteKey, routeId })
          }
        }}
        routeOrigin={routeOrigin}
        routeDestination={routeDestination}
        pickingEndpoint={pickingEndpoint}
        onPickRouteCoord={handlePickRouteCoord}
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
          <div className="glass-pill pointer-events-auto flex items-center gap-2.5 rounded-xl px-3 py-1.5">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-[#18181B] text-[#FAFAFA]">
                <Wind className="h-3.5 w-3.5" />
              </span>
              <h1 className="text-sm font-semibold tracking-tight text-[#FAFAFA]">
                {BRAND.name}
              </h1>
            </div>

            <div className="h-4 w-px bg-white/[0.08]" />

            {/* Quick Jump City Pills */}
            <nav className="flex items-center gap-1" aria-label="City presets">
              {CITY_PRESETS.map((city) => {
                const isNear = coordsMatchWithin(target, city, 0.08)
                return (
                  <button
                    key={city.id}
                    type="button"
                    onClick={() => handleSelectCity(city.id)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      isNear
                        ? 'border border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                        : 'border border-transparent text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                    }`}
                  >
                    <MapPin className="h-3 w-3" />
                    {city.name}
                  </button>
                )
              })}
            </nav>

            <div className="hidden h-4 w-px bg-white/[0.08] sm:block" />

            <button
              type="button"
              onClick={handleCopyCoords}
              title="Copy queried coordinates"
              className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[#A1A1AA] tabular-nums transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA] sm:inline-flex"
            >
              {copiedCoords ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Crosshair className="h-3.5 w-3.5 text-[#8E95A2]" />
              )}
              <span>
                {target.lat.toFixed(4)}, {target.lon.toFixed(4)}
              </span>
            </button>
          </div>

          {activePreset && (
            <div
              className="glass-pill pointer-events-auto inline-flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-[11px]"
              role="status"
            >
              <span className="font-medium text-[#FAFAFA]">
                Replay: {activePreset.shortName}
              </span>
              <span className="h-3.5 w-px bg-white/[0.08]" />
              <button
                type="button"
                onClick={() => handleModeChange('auto')}
                title="Exit sample replay and restore live queries"
                className="rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-400 transition-colors hover:bg-emerald-500/15"
              >
                Live
              </button>
            </div>
          )}

          {/* Right Controls: Refresh & Collapsible Labs */}
          <div className="pointer-events-auto flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void runQuery(target.lat, target.lon, mode, activePresetId)
              }
              className="glass-pill flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA]"
              aria-label="Refresh air quality query"
              title="Refresh air quality query"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              />
            </button>

            <button
              type="button"
              aria-expanded={routePanelOpen}
              onClick={toggleRoutePanel}
              className={`glass-pill inline-flex items-center gap-1.5 sm:gap-2 rounded-lg px-3 py-1.5 sm:px-3.5 text-xs font-medium transition-colors ${
                routePanelOpen
                  ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              <Route className="h-3.5 w-3.5 shrink-0 text-[#A1A1AA]" />
              <span>Clean Route</span>
              {routeData && (
                <span className="rounded-md border border-emerald-500/20 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400 tabular-nums">
                  {routeData.alternatives_available &&
                  routeData.dose_reduction_pct > 0
                    ? `-${Math.round(routeData.dose_reduction_pct)}%`
                    : `${routeData.routes.length} rt`}
                </span>
              )}
            </button>

            <button
              type="button"
              aria-expanded={simulatorOpen}
              onClick={toggleSimulator}
              className={`glass-pill inline-flex items-center gap-1.5 sm:gap-2 rounded-lg px-3 py-1.5 sm:px-3.5 text-xs font-medium transition-colors ${
                simulatorOpen
                  ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              <Eye className="h-3.5 w-3.5 shrink-0 text-[#A1A1AA]" />
              <span className="sm:hidden">Haze Lab</span>
              <span className="hidden sm:inline">Haze &amp; Lung Lab</span>
              <span className="rounded-md border border-white/[0.08] bg-[#18181B] px-1.5 py-0.5 text-[10px] font-semibold text-[#A1A1AA] tabular-nums">
                {air?.pm25_ug_m3 != null
                  ? `${liveVisibility.visualRangeKm >= 100 ? Math.round(liveVisibility.visualRangeKm) : liveVisibility.visualRangeKm.toFixed(1)} km`
                  : 'Sim'}
              </span>
            </button>

            <button
              type="button"
              aria-expanded={drawerOpen}
              onClick={toggleEvalDrawer}
              className={`glass-pill inline-flex items-center gap-1.5 sm:gap-2 rounded-lg px-3 py-1.5 sm:px-3.5 text-xs font-medium transition-colors ${
                drawerOpen
                  ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              <Terminal className="h-3.5 w-3.5 shrink-0 text-[#A1A1AA]" />
              <span className="sm:hidden">Eval Lab</span>
              <span className="hidden sm:inline">API &amp; Eval Lab</span>
              <span
                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                  isSampleFallback
                    ? 'border-amber-500/20 bg-amber-500/10 text-amber-400'
                    : 'border-emerald-500/20 bg-emerald-500/10 text-emerald-400'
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
              className="glass-pill inline-flex items-center gap-2 rounded-lg px-3 py-1 text-[11px] font-medium text-[#A1A1AA]"
            >
              <RefreshCw className="h-3 w-3 animate-spin text-[#A1A1AA]" />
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
              isSwrRefreshing={swrHydrated && loading}
              collapsed={panelCollapsed}
              onToggleCollapse={() => setPanelCollapsed((prev) => !prev)}
              advisory={visibleAdvisory}
              advisoryLoading={advisoryLoading}
              advisoryError={visibleAdvisoryError}
              advisoryLanguage={advisoryLanguage}
              onAdvisoryLanguageChange={setAdvisoryLanguage}
              onLoadSampleReplay={() => handleModeChange('sample')}
              onRetryLive={() => {
                if (mode === 'auto' && activePresetId === null) {
                  void runQuery(target.lat, target.lon, 'auto', null)
                  return
                }
                setMode('auto')
                setActivePresetId(null)
              }}
            />
          </div>

          <div className="ml-auto flex h-full min-h-0 flex-col items-end justify-between">
            <CleanRoutePanel
              open={routePanelOpen}
              onClose={() => {
                setRoutePanelOpen(false)
                setPickingEndpoint(null)
              }}
              travelMode={travelMode}
              onTravelModeChange={setTravelMode}
              origin={routeOrigin}
              destination={routeDestination}
              pickingEndpoint={pickingEndpoint}
              onTogglePickEndpoint={(ep) =>
                setPickingEndpoint((prev) => (prev === ep ? null : ep))
              }
              onSetOrigin={(pt) => {
                setRouteOrigin(pt)
                setPickingEndpoint(null)
              }}
              onSetDestination={(pt) => {
                setRouteDestination(pt)
                setPickingEndpoint(null)
              }}
              onSwapEndpoints={handleSwapEndpoints}
              onClearRoute={handleClearRoute}
              currentTarget={{ lat: target.lat, lon: target.lon }}
              pinnedPlaces={pinnedPlaces}
              routeData={routeData}
              selectedRouteId={selectedRouteId}
              onSelectRoute={(routeId) => {
                if (activeRouteKey) {
                  setSelectedRouteState({ key: activeRouteKey, routeId })
                }
              }}
              loading={routeLoading}
              error={routeError}
              isSimulatedFallback={routeSimulatedFallback}
            />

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
              <div className="glass-pill mt-auto mb-10 mr-10 hidden items-center gap-3 rounded-xl px-3.5 py-1.5 text-[11px] text-[#A1A1AA] xl:inline-flex">
                <span className="inline-flex items-center gap-1.5">
                  <Wind className="h-3 w-3 text-sky-400" />
                  Upwind ±60°
                </span>
                <span className="h-3 w-px bg-white/[0.08]" />
                <span className="inline-flex items-center gap-1.5">
                  <Ban className="h-3 w-3 text-rose-400" />
                  Spike / &gt;6h Stale
                </span>
                <span className="h-3 w-px bg-white/[0.08]" />
                <span className="inline-flex items-center gap-1.5">
                  <Flame className="h-3 w-3 text-amber-400" />
                  FIRMS Plume
                </span>
                <span className="h-3 w-px bg-white/[0.08]" />
                <span className="text-[#8E95A2]">Click map to query</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}

export default App
