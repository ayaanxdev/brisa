import type {
  AdvisoryLanguage,
  AirAdvisoryResponse,
  ClaimGuardEvalSummary,
  CrisisPresetId,
  CurrentAirResponse,
  DataSourceMode,
  EndpointTelemetry,
  ExcludedStation,
  GeocodeResponse,
  GeocodeResult,
  HealthResponse,
  HotspotItem,
  HotspotsResponse,
  RouteComparisonItem,
  RouteComparisonResponse,
  SpikeRejection,
  TravelMode,
  UsedStation,
} from '../types/air'
import { buildSampleData, buildSampleRouteComparison } from '../data/samples'
import { haversineKm, isWithinUpwindCone } from './geo'

const configuredApiBase = import.meta.env.VITE_API_BASE_URL?.trim()
const hasExplicitApiBase = Boolean(configuredApiBase)
const rawApiBase = hasExplicitApiBase ? configuredApiBase! : '/api/v1'
const API_BASE = rawApiBase === '/' ? '/' : rawApiBase.replace(/\/+$/, '')

// Map the relative Vite proxy default to its local backend label;
// keep explicit VITE_API_BASE_URL overrides verbatim.
export const DISPLAY_API_BASE = hasExplicitApiBase
  ? API_BASE
  : 'http://127.0.0.1:8000/api/v1'

export function formatTelemetryEndpoint(endpoint: string): string {
  if (
    DISPLAY_API_BASE.startsWith('http://') ||
    DISPLAY_API_BASE.startsWith('https://')
  ) {
    try {
      const origin = new URL(DISPLAY_API_BASE).origin
      if (endpoint.startsWith(origin)) {
        return endpoint.slice(origin.length) || '/'
      }
    } catch {
      // Return verbatim if DISPLAY_API_BASE is not a full URL
    }
  }
  return endpoint
}

const AIR_TIMEOUT_MS = 10_000
const ADVISORY_TIMEOUT_MS = 10_000
const HOTSPOTS_TIMEOUT_MS = 8_000
const HEALTH_TIMEOUT_MS = 3_000
const ROUTE_TIMEOUT_MS = 12_000
const GEOCODE_TIMEOUT_MS = 5_000
const WARMUP_HEALTH_TIMEOUT_MS = 45_000

export const SWR_SNAPSHOT_KEY = 'brisa:swr:v1'
const MAX_SWR_SNAPSHOT_BYTES = 128 * 1024

export interface SwrSnapshot {
  savedAt: string
  air: CurrentAirResponse
  hotspots: HotspotsResponse
}

function isValidOptionalLatLon(rec: Record<string, unknown>): boolean {
  const validLat =
    rec.lat == null || (isFiniteNumber(rec.lat) && rec.lat >= -90 && rec.lat <= 90)
  const validLon =
    rec.lon == null || (isFiniteNumber(rec.lon) && rec.lon >= -180 && rec.lon <= 180)
  return validLat && validLon
}

function isValidUsedStation(value: unknown): value is UsedStation {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.station_id === 'string' &&
    typeof rec.station_name === 'string' &&
    isFiniteNumber(rec.distance_km) &&
    rec.distance_km >= 0 &&
    isFiniteNumber(rec.age_hours) &&
    rec.age_hours >= 0 &&
    isFiniteNumber(rec.pm25_ug_m3) &&
    rec.pm25_ug_m3 >= 0 &&
    isFiniteNumber(rec.weight) &&
    rec.weight >= 0 &&
    isFiniteNumber(rec.weight_share) &&
    rec.weight_share >= 0 &&
    isValidOptionalLatLon(rec)
  )
}

function isValidExcludedStation(value: unknown): value is ExcludedStation {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.station_id === 'string' &&
    typeof rec.station_name === 'string' &&
    typeof rec.reason === 'string' &&
    isFiniteNumber(rec.distance_km) &&
    rec.distance_km >= 0 &&
    isFiniteNumber(rec.age_hours) &&
    rec.age_hours >= 0 &&
    (rec.pm25_ug_m3 == null ||
      (isFiniteNumber(rec.pm25_ug_m3) && rec.pm25_ug_m3 >= 0)) &&
    isValidOptionalLatLon(rec)
  )
}

function isValidSpikeRejection(value: unknown): value is SpikeRejection {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.station_id === 'string' &&
    typeof rec.station_name === 'string' &&
    typeof rec.reason === 'string' &&
    isFiniteNumber(rec.distance_km) &&
    rec.distance_km >= 0 &&
    isFiniteNumber(rec.pm25_ug_m3) &&
    rec.pm25_ug_m3 >= 0 &&
    isFiniteNumber(rec.median_pm25) &&
    rec.median_pm25 >= 0 &&
    (rec.age_hours == null ||
      (isFiniteNumber(rec.age_hours) && rec.age_hours >= 0)) &&
    isValidOptionalLatLon(rec)
  )
}

function isValidSwrAir(data: unknown): data is CurrentAirResponse {
  if (typeof data !== 'object' || data === null) return false
  const rec = data as Record<string, unknown>
  if (
    !isValidCoordinates(rec.coordinates) ||
    (rec.source_type !== 'live_fused' && rec.source_type !== 'regional_estimate') ||
    (rec.pm25_ug_m3 != null &&
      (!isFiniteNumber(rec.pm25_ug_m3) || rec.pm25_ug_m3 < 0)) ||
    (rec.pm25_uncertainty_ug_m3 != null &&
      (!isFiniteNumber(rec.pm25_uncertainty_ug_m3) ||
        rec.pm25_uncertainty_ug_m3 < 0)) ||
    typeof rec.aqi !== 'object' ||
    rec.aqi === null ||
    typeof rec.wind !== 'object' ||
    rec.wind === null ||
    typeof rec.provenance !== 'object' ||
    rec.provenance === null ||
    typeof rec.thermal_hotspots !== 'object' ||
    rec.thermal_hotspots === null
  ) {
    return false
  }
  const wind = rec.wind as Record<string, unknown>
  if (
    (wind.speed_ms != null && (!isFiniteNumber(wind.speed_ms) || wind.speed_ms < 0)) ||
    (wind.from_deg != null && !isFiniteNumber(wind.from_deg)) ||
    (wind.temperature_c != null && !isFiniteNumber(wind.temperature_c))
  ) {
    return false
  }
  const prov = rec.provenance as Record<string, unknown>
  return (
    Array.isArray(prov.used_stations) &&
    Array.isArray(prov.excluded_stations) &&
    Array.isArray(prov.spike_rejections)
  )
}

function isValidHotspotItem(value: unknown): value is HotspotItem {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    isFiniteNumber(rec.latitude) &&
    rec.latitude >= -90 &&
    rec.latitude <= 90 &&
    isFiniteNumber(rec.longitude) &&
    rec.longitude >= -180 &&
    rec.longitude <= 180 &&
    isFiniteNumber(rec.distance_km) &&
    rec.distance_km >= 0 &&
    isFiniteNumber(rec.bearing_from_target_deg) &&
    typeof rec.is_upwind === 'boolean' &&
    (rec.brightness == null || isFiniteNumber(rec.brightness)) &&
    (rec.frp == null || isFiniteNumber(rec.frp)) &&
    (rec.confidence == null || typeof rec.confidence === 'string') &&
    (rec.acq_date == null || typeof rec.acq_date === 'string') &&
    (rec.acq_time == null || typeof rec.acq_time === 'string') &&
    (rec.satellite == null || typeof rec.satellite === 'string')
  )
}

function isValidSwrHotspots(data: unknown): data is HotspotsResponse {
  if (typeof data !== 'object' || data === null) return false
  const rec = data as Record<string, unknown>
  return isValidCoordinates(rec.coordinates) && Array.isArray(rec.hotspots)
}

export function loadSwrSnapshot(): SwrSnapshot | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(SWR_SNAPSHOT_KEY)
    if (!raw || raw.length > MAX_SWR_SNAPSHOT_BYTES) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const rec = parsed as Record<string, unknown>
    if (
      typeof rec.savedAt !== 'string' ||
      !isValidSwrAir(rec.air) ||
      !isValidSwrHotspots(rec.hotspots)
    ) {
      return null
    }
    const filteredUsed = rec.air.provenance.used_stations.filter(isValidUsedStation)
    const filteredExcluded = rec.air.provenance.excluded_stations.filter(
      isValidExcludedStation,
    )
    const filteredSpikes = rec.air.provenance.spike_rejections.filter(
      isValidSpikeRejection,
    )
    const filteredHotspots = rec.hotspots.hotspots.filter(isValidHotspotItem)
    return {
      savedAt: rec.savedAt,
      air: {
        ...rec.air,
        provenance: {
          used_stations: filteredUsed,
          excluded_stations: filteredExcluded,
          spike_rejections: filteredSpikes,
        },
      },
      hotspots: {
        ...rec.hotspots,
        count: filteredHotspots.length,
        hotspots: filteredHotspots,
      },
    }
  } catch {
    return null
  }
}

export function saveSwrSnapshot(
  air: CurrentAirResponse,
  hotspots: HotspotsResponse,
): void {
  if (typeof window === 'undefined') return
  if (air.source_type === 'unavailable') return
  try {
    const snapshot: SwrSnapshot = {
      savedAt: new Date().toISOString(),
      air,
      hotspots,
    }
    const encoded = JSON.stringify(snapshot)
    if (encoded.length > MAX_SWR_SNAPSHOT_BYTES) return
    window.localStorage.setItem(SWR_SNAPSHOT_KEY, encoded)
  } catch {
    // Storage quota or restricted mode
  }
}

export class ApiHttpError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiHttpError'
    this.status = status
  }
}

export async function pingBackendHealth(
  signal?: AbortSignal,
): Promise<HealthResponse | null> {
  try {
    const { data } = await fetchJsonWithTiming<HealthResponse>(
      '/health',
      WARMUP_HEALTH_TIMEOUT_MS,
      signal,
    )
    return data
  } catch {
    return null
  }
}

async function fetchJsonWithTiming<T>(
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
  init?: RequestInit,
): Promise<{ data: T; latencyMs: number; httpStatus: number }> {
  if (signal?.aborted) {
    throw new DOMException('Request aborted', 'AbortError')
  }

  const reqController = new AbortController()
  let timedOut = false
  const onCallerAbort = () => reqController.abort()
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timeoutId = window.setTimeout(() => {
    timedOut = true
    reqController.abort()
  }, timeoutMs)

  const start = performance.now()
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: init?.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        ...(init?.headers ?? {}),
      },
      body: init?.body,
      signal: reqController.signal,
    })
    if (!res.ok) {
      let detailMsg = `HTTP ${res.status} ${res.statusText}`.trim()
      try {
        const errBody = (await res.json()) as Record<string, unknown>
        if (typeof errBody?.detail === 'string' && errBody.detail.trim()) {
          detailMsg = errBody.detail.trim()
        }
      } catch {
        // Ignore non-JSON error bodies
      }
      throw new ApiHttpError(res.status, detailMsg)
    }
    const data = (await res.json()) as T
    const latencyMs = Math.round(performance.now() - start)
    return { data, latencyMs, httpStatus: res.status }
  } catch (err) {
    if (timedOut && !signal?.aborted) {
      throw new Error(`Request timed out after ${timeoutMs} ms`)
    }
    throw err
  } finally {
    window.clearTimeout(timeoutId)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}

export interface BrisaFetchResult {
  air: CurrentAirResponse
  hotspots: HotspotsResponse
  health: HealthResponse | null
  isSampleFallback: boolean
  liveError: string | null
  telemetries: EndpointTelemetry[]
}

export async function queryBrisaLocation(
  lat: number,
  lon: number,
  mode: DataSourceMode,
  signal?: AbortSignal,
  presetId?: CrisisPresetId | null,
): Promise<BrisaFetchResult> {
  const rLat = Number(lat.toFixed(4))
  const rLon = Number(lon.toFixed(4))
  const nowIso = new Date().toISOString()

  if (mode === 'sample') {
    const sample = buildSampleData(rLat, rLon, presetId)
    return {
      air: sample.air,
      hotspots: sample.hotspots,
      health: { status: 'sample', service: 'brisa-eval-lab', phase: 'phase-1' },
      isSampleFallback: true,
      liveError: null,
      telemetries: [
        {
          endpoint: `${DISPLAY_API_BASE}/air/current?lat=${rLat}&lon=${rLon}`,
          method: 'GET',
          status: 'sample',
          httpStatus: null,
          latencyMs: 0,
          cacheHit: null,
          timestamp: nowIso,
        },
        {
          endpoint: `${DISPLAY_API_BASE}/hotspots?lat=${rLat}&lon=${rLon}&radius_km=50&days=2`,
          method: 'GET',
          status: 'sample',
          httpStatus: null,
          latencyMs: 0,
          cacheHit: null,
          timestamp: nowIso,
        },
      ],
    }
  }

  const airPath = `/air/current?lat=${rLat}&lon=${rLon}`
  const hotspotsPath = `/hotspots?lat=${rLat}&lon=${rLon}&radius_km=50&days=2`
  const healthPath = `/health`

  const [airOutcome, hotspotsOutcome, healthOutcome] = await Promise.allSettled([
    fetchJsonWithTiming<CurrentAirResponse>(airPath, AIR_TIMEOUT_MS, signal),
    fetchJsonWithTiming<HotspotsResponse>(hotspotsPath, HOTSPOTS_TIMEOUT_MS, signal),
    fetchJsonWithTiming<HealthResponse>(healthPath, HEALTH_TIMEOUT_MS, signal),
  ])

  if (signal?.aborted) {
    throw new DOMException('Request aborted', 'AbortError')
  }

  const telemetries: EndpointTelemetry[] = []

  if (airOutcome.status === 'fulfilled') {
    const air = airOutcome.value.data
    const hotspotsRaw: HotspotsResponse =
      hotspotsOutcome.status === 'fulfilled'
        ? hotspotsOutcome.value.data
        : {
            coordinates: { lat: rLat, lon: rLon },
            radius_km: 50,
            days: 2,
            count: 0,
            hotspots: [],
          }

    // Recompute upwind flag against target wind direction for /hotspots items
    const hotspots: HotspotsResponse = {
      ...hotspotsRaw,
      hotspots: hotspotsRaw.hotspots.map((h) => ({
        ...h,
        is_upwind: isWithinUpwindCone(
          rLat,
          rLon,
          h.latitude,
          h.longitude,
          air.wind.from_deg,
          60,
        ),
      })),
    }

    telemetries.push({
      endpoint: `${DISPLAY_API_BASE}${airPath}`,
      method: 'GET',
      status: 'live',
      httpStatus: airOutcome.value.httpStatus,
      latencyMs: airOutcome.value.latencyMs,
      cacheHit: air.cache_hit,
      timestamp: nowIso,
    })

    if (hotspotsOutcome.status === 'fulfilled') {
      telemetries.push({
        endpoint: `${DISPLAY_API_BASE}${hotspotsPath}`,
        method: 'GET',
        status: 'live',
        httpStatus: hotspotsOutcome.value.httpStatus,
        latencyMs: hotspotsOutcome.value.latencyMs,
        cacheHit: null,
        timestamp: nowIso,
      })
    } else {
      telemetries.push({
        endpoint: `${DISPLAY_API_BASE}${hotspotsPath}`,
        method: 'GET',
        status: 'error',
        httpStatus: null,
        latencyMs: 0,
        cacheHit: null,
        timestamp: nowIso,
        error:
          hotspotsOutcome.reason instanceof Error
            ? hotspotsOutcome.reason.message
            : 'Hotspots request failed',
      })
    }

    saveSwrSnapshot(air, hotspots)

    return {
      air,
      hotspots,
      health: healthOutcome.status === 'fulfilled' ? healthOutcome.value.data : null,
      isSampleFallback: false,
      liveError: null,
      telemetries,
    }
  }

  const errMsg =
    airOutcome.reason instanceof Error
      ? airOutcome.reason.message
      : `Backend unreachable at ${DISPLAY_API_BASE}`

  if (mode === 'live') {
    throw new Error(errMsg)
  }

  // Auto mode fallback when backend is offline
  const sample = buildSampleData(rLat, rLon, presetId)
  return {
    air: sample.air,
    hotspots: sample.hotspots,
    health: null,
    isSampleFallback: true,
    liveError: errMsg,
    telemetries: [
      {
        endpoint: `${DISPLAY_API_BASE}${airPath}`,
        method: 'GET',
        status: 'error',
        httpStatus: null,
        latencyMs: 0,
        cacheHit: null,
        timestamp: nowIso,
        error: errMsg,
      },
      {
        endpoint: `${DISPLAY_API_BASE}${hotspotsPath}`,
        method: 'GET',
        status: 'sample',
        httpStatus: null,
        latencyMs: 0,
        cacheHit: null,
        timestamp: nowIso,
      },
    ],
  }
}

function fmtOpt(val: number | null | undefined, decimals = 1): string {
  if (val == null || !Number.isFinite(val)) return '--'
  return Number.isInteger(val) && decimals === 0 ? String(val) : val.toFixed(decimals)
}

export function buildLocalAdvisory(
  air: CurrentAirResponse,
  language: AdvisoryLanguage,
  fallbackReason = 'backend_unreachable',
): AirAdvisoryResponse {
  const pm25 = air.pm25_ug_m3
  const naqi = air.aqi.india_naqi
  const epa = air.aqi.us_epa_aqi
  const windSpeed = air.wind.speed_ms
  const upwindCount = air.thermal_hotspots.upwind_count ?? 0
  const stationCount = air.provenance.used_stations.length
  const isRegional = air.source_type === 'regional_estimate'

  const band: 'good' | 'moderate' | 'poor' | 'severe' | 'unknown' =
    naqi == null
      ? 'unknown'
      : naqi <= 100
        ? 'good'
        : naqi <= 200
          ? 'moderate'
          : naqi <= 300
            ? 'poor'
            : 'severe'

  const pmTxt = fmtOpt(pm25, 1)
  const naqiTxt = fmtOpt(naqi, 0)
  const epaTxt = fmtOpt(epa, 0)
  const windTxt = fmtOpt(windSpeed, 1)

  const headlines: Record<typeof band, Record<AdvisoryLanguage, string>> = {
    good: {
      en: `Air quality is ${air.aqi.india_category ?? 'Good'} (NAQI ${naqiTxt})`,
      hi: `हवा की गुणवत्ता संतोषजनक है (NAQI ${naqiTxt})`,
      hinglish: `Air quality abhi theek hai (NAQI ${naqiTxt})`,
      kn: `ಗಾಳಿಯ ಗುಣಮಟ್ಟ ಉತ್ತಮವಾಗಿದೆ (NAQI ${naqiTxt})`,
    },
    moderate: {
      en: `Moderate air quality — sensitive groups take care (NAQI ${naqiTxt})`,
      hi: `मध्यम वायु गुणवत्ता — संवेदनशील लोग सावधानी बरतें (NAQI ${naqiTxt})`,
      hinglish: `Air quality moderate hai — sensitive log dhyaan rakhein (NAQI ${naqiTxt})`,
      kn: `ಮಧ್ಯಮ ಗಾಳಿಯ ಗುಣಮಟ್ಟ — ಸೂಕ್ಷ್ಮ ಆರೋಗ್ಯದವರು ಎಚ್ಚರವಹಿಸಿ (NAQI ${naqiTxt})`,
    },
    poor: {
      en: `Poor air quality — wear an N95 mask outdoors (NAQI ${naqiTxt})`,
      hi: `खराब वायु गुणवत्ता — बाहर N95 मास्क पहनें (NAQI ${naqiTxt})`,
      hinglish: `Air quality poor hai — bahar N95 mask zaroor pehnein (NAQI ${naqiTxt})`,
      kn: `ಕಳಪೆ ಗಾಳಿಯ ಗುಣಮಟ್ಟ — ಹೊರಗೆ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ (NAQI ${naqiTxt})`,
    },
    severe: {
      en: `High pollution alert — limit outdoor exposure (NAQI ${naqiTxt})`,
      hi: `प्रदूषण चेतावनी — बाहर जाने से बचें और N95 मास्क पहनें (NAQI ${naqiTxt})`,
      hinglish: `High pollution alert — bahar kam niklein aur N95 mask pehnein (NAQI ${naqiTxt})`,
      kn: `ಹೆಚ್ಚಿನ ಮಾಲಿನ್ಯ ಎಚ್ಚರಿಕೆ — ಹೊರಗಿನ ಓಡಾಟ ಕಡಿಮೆ ಮಾಡಿ (NAQI ${naqiTxt})`,
    },
    unknown: {
      en: 'Air quality telemetry currently limited',
      hi: 'वायु गुणवत्ता डेटा अभी सीमित है',
      hinglish: 'Air quality data abhi limited hai',
      kn: 'ಗಾಳಿಯ ಗುಣಮಟ್ಟದ ಮಾಹಿತಿ ಸದ್ಯಕ್ಕೆ ಸೀಮಿತವಾಗಿದೆ',
    },
  }

  const metrics: Record<AdvisoryLanguage, string> = {
    en: `PM2.5 is ${pmTxt} µg/m³ with India NAQI ${naqiTxt} (${air.aqi.india_category ?? 'Unavailable'}), US EPA AQI ${epaTxt}, and wind speed ${windTxt} m/s.`,
    hi: `PM2.5 ${pmTxt} µg/m³ है, भारत NAQI ${naqiTxt} (${air.aqi.india_category ?? 'अज्ञात'}) और US EPA AQI ${epaTxt} है, तथा हवा की गति ${windTxt} m/s है।`,
    hinglish: `PM2.5 ${pmTxt} µg/m³ hai, India NAQI ${naqiTxt} (${air.aqi.india_category ?? 'Unknown'}) aur US EPA AQI ${epaTxt} hai, saath hi hawa ki speed ${windTxt} m/s hai.`,
    kn: `PM2.5 ಮಟ್ಟ ${pmTxt} µg/m³ ಆಗಿದೆ, ಭಾರತ NAQI ${naqiTxt} (${air.aqi.india_category ?? 'ಲಭ್ಯವಿಲ್ಲ'}) ಮತ್ತು US EPA AQI ${epaTxt} ಇದೆ, ಗಾಳಿಯ ವೇಗ ${windTxt} m/s ಆಗಿದೆ.`,
  }

  const provenance: Record<AdvisoryLanguage, string> = isRegional
    ? {
        en: `This is a regional model estimate (active ground stations: ${stationCount}) with ${upwindCount} upwind thermal hotspots.`,
        hi: `यह क्षेत्रीय मॉडल अनुमान है (सक्रिय ग्राउंड स्टेशन: ${stationCount}); हवा की दिशा में ${upwindCount} थर्मल हॉटस्पॉट हैं।`,
        hinglish: `Yeh regional model estimate hai (active ground stations: ${stationCount}); upwind mein ${upwindCount} thermal hotspots record hue hain.`,
        kn: `ಇದು ಪ್ರಾದೇಶಿಕ ಮಾದರಿಯ ಅಂದಾಜು (ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳು: ${stationCount}); ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ ${upwindCount} ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ.`,
      }
    : stationCount === 0
      ? {
          en: `No active ground-station readings are available (active ground stations: ${stationCount}), with ${upwindCount} upwind thermal hotspots.`,
          hi: `कोई सक्रिय ग्राउंड स्टेशन रीडिंग उपलब्ध नहीं है (सक्रिय ग्राउंड स्टेशन: ${stationCount}); हवा की दिशा में ${upwindCount} थर्मल हॉटस्पॉट हैं।`,
          hinglish: `Abhi koi active ground station reading available nahi hai (active ground stations: ${stationCount}); upwind mein ${upwindCount} thermal hotspots hain.`,
          kn: `ಯಾವುದೇ ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರದ ಮಾಪನ ಲಭ್ಯವಿಲ್ಲ (ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳು: ${stationCount}); ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ ${upwindCount} ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ.`,
        }
      : {
          en: `Reading is fused from ${stationCount} active ground stations, with ${upwindCount} upwind thermal hotspots.`,
          hi: `यह रीडिंग ${stationCount} सक्रिय ग्राउंड स्टेशनों से फ्यूज़ की गई है; हवा की दिशा में ${upwindCount} थर्मल हॉटस्पॉट हैं।`,
          hinglish: `Yeh reading ${stationCount} active ground stations se fused hai; upwind mein ${upwindCount} thermal hotspots hain.`,
          kn: `ಈ ಮಾಪನವು ${stationCount} ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳಿಂದ ಸಂಯೋಜಿತವಾಗಿದೆ; ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ ${upwindCount} ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ.`,
        }

  const actionsMap: Record<typeof band, Record<AdvisoryLanguage, string[]>> = {
    good: {
      en: [
        'Outdoor exercise and normal commutes are safe for most people.',
        'Sensitive individuals can keep a light mask handy near heavy traffic.',
        upwindCount > 0
          ? `Stay alert for smoke plumes (${upwindCount} upwind hotspots).`
          : 'Cross-ventilate indoor rooms while wind dispersion remains steady.',
      ],
      hi: [
        'बाहर व्यायाम और सामान्य आवागमन अधिकांश लोगों के लिए सुरक्षित है।',
        'अधिक ट्रैफिक वाले मार्गों पर संवेदनशील व्यक्ति मास्क साथ रखें।',
        upwindCount > 0
          ? `हवा की दिशा में ${upwindCount} हॉटस्पॉट हैं, धुएं के प्रति सतर्क रहें।`
          : 'कमरे में ताज़ी हवा के लिए वेंटिलेशन खुला रख सकते हैं।',
      ],
      hinglish: [
        'Bahar walk, exercise aur normal commute zyada tar logon ke liye safe hai.',
        'Heavy traffic wali roads par sensitive log mask saath rakhein.',
        upwindCount > 0
          ? `Upwind mein ${upwindCount} hotspots hain, smoke plume par nazar rakhein.`
          : 'Ghar mein cross-ventilation khula rakh sakte hain.',
      ],
      kn: [
        'ಹೊರಗಿನ ವ್ಯಾಯಾಮ ಮತ್ತು ಸಾಮಾನ್ಯ ಪ್ರಯಾಣ ಬಹುತೇಕರಿಗೆ ಸುರಕ್ಷಿತವಾಗಿದೆ.',
        'ಹೆಚ್ಚು ವಾಹನ ದಟ್ಟಣೆ ಇರುವ ರಸ್ತೆಗಳಲ್ಲಿ ಸೂಕ್ಷ್ಮ ಆರೋಗ್ಯದವರು ಮಾಸ್ಕ್ ಬಳಸಿ.',
        upwindCount > 0
          ? `ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ ${upwindCount} ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿರುವುದರಿಂದ ಹೊಗೆಯ ಬಗ್ಗೆ ಎಚ್ಚರವಿರಲಿ.`
          : 'ಮನೆಯೊಳಗೆ ತಾಜಾ ಗಾಳಿಗಾಗಿ ಕಿಟಕಿಗಳನ್ನು ತೆರೆದಿಡಬಹುದು.',
      ],
    },
    moderate: {
      en: [
        'Reduce prolonged strenuous exertion outdoors; prefer low-traffic routes.',
        'Wear a well-fitted N95 mask on two-wheeler or open-air commutes.',
        'Keep windows closed along busy roads and monitor respiratory symptoms.',
      ],
      hi: [
        'बाहर लंबे समय तक भारी व्यायाम कम करें और कम ट्रैफिक वाले रास्ते चुनें।',
        'दोपहिया या खुले सफर में फिट होने वाला N95 मास्क पहनें।',
        'व्यस्त सड़कों के पास खिड़कियां बंद रखें और सांस से जुड़े लक्षणों पर ध्यान दें।',
      ],
      hinglish: [
        'Bahar lamba heavy workout kam karein aur low-traffic route chunein.',
        'Two-wheeler ya open commute ke liye proper N95 mask pehnein.',
        'Busy roads ke paas khidkiyan band rakhein aur asthma symptoms par dhyaan dein.',
      ],
      kn: [
        'ಹೊರಗೆ ದೀರ್ಘಕಾಲದ ಕಠಿಣ ವ್ಯಾಯಾಮ ಕಡಿಮೆ ಮಾಡಿ; ಕಡಿಮೆ ಟ್ರಾಫಿಕ್ ಮಾರ್ಗ ಬಳಸಿ.',
        'ದ್ವಿಚಕ್ರ ವಾಹನ ಅಥವಾ ತೆರೆದ ಪ್ರಯಾಣದಲ್ಲಿ ಸರಿಯಾದ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.',
        'ದಟ್ಟಣೆಯ ರಸ್ತೆಗಳ ಬಳಿ ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಡಿ ಮತ್ತು ಉಸಿರಾಟದ ಲಕ್ಷಣಗಳನ್ನು ಗಮನಿಸಿ.',
      ],
    },
    poor: {
      en: [
        'Wear a snug N95 mask during all outdoor travel and commutes.',
        'Move workouts indoors and avoid roadside walking or cycling.',
        'Use vehicle cabin recirculation mode and keep indoor air filtered.',
      ],
      hi: [
        'बाहर सभी यात्रा और आवागमन के दौरान अच्छी फिटिंग वाला N95 मास्क पहनें।',
        'व्यायाम घर के अंदर करें और मुख्य सड़कों के किनारे चलने से बचें।',
        'वाहन में एयर रीसर्कुलेशन चालू रखें और घर की हवा साफ रखें।',
      ],
      hinglish: [
        'Bahar har travel aur commute mein snug N95 mask pehnein.',
        'Exercise indoor shift karein aur main roads ke paas walking avoid karein.',
        'Gaadi mein cabin air recirculation on rakhein aur ghar ke andar rahein.',
      ],
      kn: [
        'ಹೊರಗಿನ ಎಲ್ಲಾ ಪ್ರಯಾಣದಲ್ಲೂ ಬಿಗಿಯಾದ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.',
        'ವ್ಯಾಯಾಮವನ್ನು ಒಳಾಂಗಣಕ್ಕೆ ಬದಲಾಯಿಸಿ ಮತ್ತು ರಸ್ತೆಬದಿ ನಡಿಗೆ ತಪ್ಪಿಸಿ.',
        'ವಾಹನದಲ್ಲಿ ಒಳಗಾಳಿ ಮರುಬಳಕೆ ಮೋಡ್ ಬಳಸಿ.',
      ],
    },
    severe: {
      en: [
        'Avoid unnecessary outdoor exposure; sensitive groups should stay indoors.',
        'Use a sealed N95 mask if outdoor commute is unavoidable.',
        'Keep doors and windows sealed and run indoor air filtration if available.',
      ],
      hi: [
        'अनावश्यक रूप से बाहर न निकलें; बच्चे, बुजुर्ग और श्वसन रोगी घर के अंदर रहें।',
        'यदि बाहर जाना जरूरी हो तो अच्छी तरह सील होने वाला N95 मास्क पहनें।',
        'दरवाजे व खिड़कियां बंद रखें और उपलब्ध होने पर एयर प्यूरीफायर चलाएं।',
      ],
      hinglish: [
        'Zaroori na ho toh bahar na niklein; bachche, buzurg aur asthma patients indoor rahein.',
        'Agar commute majboori ho toh sealed N95 mask zaroor lagayein.',
        'Darwaze aur khidkiyan band rakhein aur indoor air purifier use karein.',
      ],
      kn: [
        'ಅನಗತ್ಯ ಹೊರಗಿನ ಓಡಾಟ ತಪ್ಪಿಸಿ; ಮಕ್ಕಳು, ಹಿರಿಯರು ಮತ್ತು ಉಸಿರಾಟದ ತೊಂದರೆ ಇರುವವರು ಒಳಗೇ ಇರಿ.',
        'ಪ್ರಯಾಣ ಅನಿವಾರ್ಯವಾದರೆ ಬಿಗಿಯಾಗಿ ಮುಚ್ಚುವ N95 ಮಾಸ್ಕ್ ಬಳಸಿ.',
        'ಬಾಗಿಲು-ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಡಿ ಮತ್ತು ಲಭ್ಯವಿದ್ದರೆ ಏರ್ ಫಿಲ್ಟರ್ ಬಳಸಿ.',
      ],
    },
    unknown: {
      en: [
        'Ground sensor telemetry is currently unavailable; verify local conditions visually.',
        'Carry an N95 mask if haze or smoke is visible during your commute.',
        'Check back once nearby stations report fresh readings.',
      ],
      hi: [
        'ग्राउंड सेंसर डेटा अभी उपलब्ध नहीं है; स्थानीय स्थिति देखकर सावधानी बरतें।',
        'यात्रा के समय धुंध या धुआं दिखने पर N95 मास्क साथ रखें।',
        'नजदीकी स्टेशनों से नया डेटा आने पर दोबारा जांचें।',
      ],
      hinglish: [
        'Ground sensor data abhi available nahi hai; local visibility dekh kar savdhani rakhein.',
        'Commute mein dhundh ya dhuaan dikhe toh N95 mask use karein.',
        'Thodi der baad fresh station reading ke liye dobara check karein.',
      ],
      kn: [
        'ನೆಲದ ಸೆನ್ಸಾರ್ ಮಾಹಿತಿ ಸದ್ಯ ಲಭ್ಯವಿಲ್ಲ; ಸ್ಥಳೀಯ ಪರಿಸ್ಥಿತಿ ಗಮನಿಸಿ ಎಚ್ಚರವಹಿಸಿ.',
        'ಪ್ರಯಾಣದ ವೇಳೆ ಹೊಗೆ ಅಥವಾ ಮಂಜು ಕಂಡುಬಂದರೆ N95 ಮಾಸ್ಕ್ ಬಳಸಿ.',
        'ಹತ್ತಿರದ ಕೇಂದ್ರಗಳಿಂದ ಹೊಸ ಮಾಹಿತಿ ಬಂದ ನಂತರ ಮತ್ತೆ ಪರಿಶೀಲಿಸಿ.',
      ],
    },
  }

  return {
    language,
    headline: headlines[band][language],
    advisory: `${metrics[language]} ${provenance[language]}`,
    actions: actionsMap[band][language],
    verified_slots: {
      pm25_ug_m3: pm25,
      india_naqi: naqi,
      india_category: air.aqi.india_category,
      us_epa_aqi: epa,
      us_category: air.aqi.us_epa_category,
      wind_speed_ms: windSpeed,
      wind_direction_deg: air.wind.from_deg,
      upwind_hotspot_count: upwindCount,
      active_station_count: stationCount,
      is_regional_estimate: isRegional,
    },
    generation_mode: 'deterministic_fallback',
    fallback_reason: fallbackReason,
  }
}

function isValidAirAdvisory(data: unknown): data is AirAdvisoryResponse {
  if (typeof data !== 'object' || data === null) return false
  const record = data as Record<string, unknown>
  return (
    typeof record.headline === 'string' &&
    record.headline.trim().length > 0 &&
    typeof record.advisory === 'string' &&
    Array.isArray(record.actions) &&
    record.actions.every((item) => typeof item === 'string')
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isValidClaimGuardEvalSummary(
  data: unknown,
): data is ClaimGuardEvalSummary {
  if (typeof data !== 'object' || data === null) return false
  const record = data as Record<string, unknown>
  if (
    !Array.isArray(record.languages) ||
    !record.languages.every((lang) => typeof lang === 'string')
  ) {
    return false
  }
  if (
    !isFiniteNumber(record.total_cases) ||
    !isFiniteNumber(record.grounded_cases) ||
    !isFiniteNumber(record.grounded_pass_count) ||
    !isFiniteNumber(record.slot_verifier_pass_rate) ||
    !isFiniteNumber(record.adversarial_cases) ||
    !isFiniteNumber(record.adversarial_caught_count) ||
    !isFiniteNumber(record.adversarial_catch_rate)
  ) {
    return false
  }
  const latency = record.latency_ms
  if (typeof latency !== 'object' || latency === null) return false
  const latencyRecord = latency as Record<string, unknown>
  return (
    isFiniteNumber(latencyRecord.p50) && isFiniteNumber(latencyRecord.mean)
  )
}

export async function queryAirAdvisory(
  air: CurrentAirResponse,
  language: AdvisoryLanguage,
  mode: DataSourceMode,
  signal?: AbortSignal,
): Promise<AirAdvisoryResponse> {
  if (mode === 'sample') {
    return buildLocalAdvisory(air, language, 'sample_mode')
  }

  try {
    const { data } = await fetchJsonWithTiming<unknown>(
      '/air/advisory',
      ADVISORY_TIMEOUT_MS,
      signal,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language,
          lat: air.coordinates.lat,
          lon: air.coordinates.lon,
          pm25_ug_m3: air.pm25_ug_m3,
          india_naqi: air.aqi.india_naqi,
          india_category: air.aqi.india_category,
          us_epa_aqi: air.aqi.us_epa_aqi,
          us_category: air.aqi.us_epa_category,
          wind_speed_ms: air.wind.speed_ms,
          wind_direction_deg: air.wind.from_deg,
          upwind_hotspot_count: air.thermal_hotspots.upwind_count,
          active_station_count: air.provenance.used_stations.length,
          is_regional_estimate: air.source_type === 'regional_estimate',
        }),
      },
    )
    if (!isValidAirAdvisory(data)) {
      return buildLocalAdvisory(air, language, 'invalid_response')
    }
    return data
  } catch (err) {
    if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw err
    }
    if (mode === 'live') {
      throw err
    }
    return buildLocalAdvisory(air, language, 'backend_unreachable')
  }
}

export async function queryClaimGuardEvalSummary(
  signal?: AbortSignal,
): Promise<ClaimGuardEvalSummary | null> {
  try {
    const { data } = await fetchJsonWithTiming<unknown>(
      '/evals/claimguard',
      HEALTH_TIMEOUT_MS,
      signal,
    )
    return isValidClaimGuardEvalSummary(data) ? data : null
  } catch {
    return null
  }
}

function isValidCoordinates(value: unknown): value is { lat: number; lon: number } {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    isFiniteNumber(rec.lat) &&
    rec.lat >= -90 &&
    rec.lat <= 90 &&
    isFiniteNumber(rec.lon) &&
    rec.lon >= -180 &&
    rec.lon <= 180
  )
}

function isValidRouteItem(value: unknown): value is RouteComparisonItem {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  if (
    typeof rec.id !== 'string' ||
    !isFiniteNumber(rec.distance_km) ||
    rec.distance_km <= 0 ||
    !isFiniteNumber(rec.duration_min) ||
    rec.duration_min <= 0 ||
    !isFiniteNumber(rec.avg_pm25_ug_m3) ||
    rec.avg_pm25_ug_m3 < 0 ||
    !isFiniteNumber(rec.peak_pm25_ug_m3) ||
    rec.peak_pm25_ug_m3 < 0 ||
    !isFiniteNumber(rec.inhaled_ug_pm25) ||
    rec.inhaled_ug_pm25 < 0 ||
    !isFiniteNumber(rec.who_daily_dose_pct) ||
    rec.who_daily_dose_pct < 0 ||
    typeof rec.is_fastest !== 'boolean' ||
    typeof rec.is_cleanest !== 'boolean' ||
    (rec.source_type !== 'live_fused' &&
      rec.source_type !== 'cached' &&
      rec.source_type !== 'fallback' &&
      rec.source_type !== 'simulated')
  ) {
    return false
  }
  const geom = rec.geometry
  if (typeof geom !== 'object' || geom === null) return false
  const geomRec = geom as Record<string, unknown>
  if (
    geomRec.type !== 'LineString' ||
    !Array.isArray(geomRec.coordinates) ||
    geomRec.coordinates.length < 2
  ) {
    return false
  }
  for (const pt of geomRec.coordinates) {
    if (
      !Array.isArray(pt) ||
      pt.length < 2 ||
      !isFiniteNumber(pt[0]) ||
      !isFiniteNumber(pt[1])
    ) {
      return false
    }
  }
  if (!Array.isArray(rec.sampled_points) || rec.sampled_points.length === 0) {
    return false
  }
  for (const sp of rec.sampled_points) {
    if (typeof sp !== 'object' || sp === null) return false
    const spRec = sp as Record<string, unknown>
    if (
      !isFiniteNumber(spRec.lat) ||
      !isFiniteNumber(spRec.lon) ||
      !isFiniteNumber(spRec.pm25_ug_m3) ||
      spRec.pm25_ug_m3 < 0
    ) {
      return false
    }
  }
  return true
}

export function isValidRouteComparisonResponse(
  data: unknown,
): data is RouteComparisonResponse {
  if (typeof data !== 'object' || data === null) return false
  const rec = data as Record<string, unknown>
  if (
    !isValidCoordinates(rec.origin) ||
    !isValidCoordinates(rec.destination) ||
    (rec.mode !== 'foot' && rec.mode !== 'bike') ||
    !isFiniteNumber(rec.ventilation_l_min) ||
    !isFiniteNumber(rec.who_daily_budget_ug) ||
    typeof rec.alternatives_available !== 'boolean' ||
    typeof rec.fastest_route_id !== 'string' ||
    typeof rec.cleanest_route_id !== 'string' ||
    !isFiniteNumber(rec.dose_reduction_pct) ||
    !isFiniteNumber(rec.extra_duration_min) ||
    typeof rec.attribution !== 'string' ||
    !Array.isArray(rec.routes) ||
    rec.routes.length === 0
  ) {
    return false
  }
  return rec.routes.every((route) => isValidRouteItem(route))
}

export interface RouteComparisonFetchResult {
  data: RouteComparisonResponse
  isSimulatedFallback: boolean
  liveError: string | null
}

export async function queryRouteComparison(params: {
  originLat: number
  originLon: number
  destLat: number
  destLon: number
  travelMode: TravelMode
  mode: DataSourceMode
  presetId?: CrisisPresetId | null
  signal?: AbortSignal
}): Promise<RouteComparisonFetchResult> {
  const {
    originLat,
    originLon,
    destLat,
    destLon,
    travelMode,
    mode,
    presetId,
    signal,
  } = params

  const straightKm = haversineKm(originLat, originLon, destLat, destLon)
  if (straightKm < 0.1) {
    throw new ApiHttpError(
      422,
      'Point A and Point B must be at least 100 meters apart.',
    )
  }
  if (straightKm > 25.0) {
    throw new ApiHttpError(
      422,
      'Corridor exceeds the 25 km limit for walking and cycling comparisons.',
    )
  }

  if (mode === 'sample') {
    return {
      data: buildSampleRouteComparison(
        originLat,
        originLon,
        destLat,
        destLon,
        travelMode,
        presetId,
      ),
      isSimulatedFallback: true,
      liveError: null,
    }
  }

  const oLat = Number(originLat.toFixed(5))
  const oLon = Number(originLon.toFixed(5))
  const dLat = Number(destLat.toFixed(5))
  const dLon = Number(destLon.toFixed(5))
  const path =
    `/routes/compare?origin_lat=${oLat}&origin_lon=${oLon}` +
    `&dest_lat=${dLat}&dest_lon=${dLon}&mode=${travelMode}`

  try {
    const { data } = await fetchJsonWithTiming<unknown>(
      path,
      ROUTE_TIMEOUT_MS,
      signal,
    )
    if (!isValidRouteComparisonResponse(data)) {
      throw new Error('Route comparison response failed payload validation.')
    }
    return {
      data,
      isSimulatedFallback: false,
      liveError: null,
    }
  } catch (err) {
    if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      throw err
    }
    if (err instanceof ApiHttpError && err.status === 422) {
      throw err
    }
    const errMsg =
      err instanceof Error ? err.message : 'Clean-air routing service unreachable.'
    if (mode === 'live') {
      throw new Error(errMsg)
    }
    return {
      data: buildSampleRouteComparison(
        originLat,
        originLon,
        destLat,
        destLon,
        travelMode,
        presetId,
      ),
      isSimulatedFallback: true,
      liveError: errMsg,
    }
  }
}

export async function searchGeocodePlaces(params: {
  query: string
  lat?: number | null
  lon?: number | null
  limit?: number
  signal?: AbortSignal
}): Promise<GeocodeResult[]> {
  const trimmed = params.query.trim().replace(/\s+/g, ' ')
  if (trimmed.length < 2) return []

  const search = new URLSearchParams()
  search.set('q', trimmed.slice(0, 120))
  search.set('limit', String(Math.min(5, Math.max(1, params.limit ?? 5))))
  if (
    params.lat != null &&
    params.lon != null &&
    Number.isFinite(params.lat) &&
    Number.isFinite(params.lon)
  ) {
    search.set('lat', params.lat.toFixed(4))
    search.set('lon', params.lon.toFixed(4))
  }

  const { data } = await fetchJsonWithTiming<unknown>(
    `/geocode?${search.toString()}`,
    GEOCODE_TIMEOUT_MS,
    params.signal,
  )
  if (
    typeof data !== 'object' ||
    data === null ||
    !Array.isArray((data as GeocodeResponse).results)
  ) {
    return []
  }

  return (data as GeocodeResponse).results.filter(
    (item): item is GeocodeResult =>
      typeof item === 'object' &&
      item !== null &&
      typeof item.label === 'string' &&
      typeof item.subtitle === 'string' &&
      isFiniteNumber(item.lat) &&
      isFiniteNumber(item.lon) &&
      item.lat >= -90 &&
      item.lat <= 90 &&
      item.lon >= -180 &&
      item.lon <= 180,
  )
}
