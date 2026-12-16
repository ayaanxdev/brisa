import type {
  CurrentAirResponse,
  DataSourceMode,
  EndpointTelemetry,
  HealthResponse,
  HotspotsResponse,
} from '../types/air'
import { buildSampleData } from '../data/samples'
import { isWithinUpwindCone } from './geo'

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
const HOTSPOTS_TIMEOUT_MS = 8_000
const HEALTH_TIMEOUT_MS = 3_000

async function fetchJsonWithTiming<T>(
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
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
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: reqController.signal,
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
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
): Promise<BrisaFetchResult> {
  const rLat = Number(lat.toFixed(4))
  const rLon = Number(lon.toFixed(4))
  const nowIso = new Date().toISOString()

  if (mode === 'sample') {
    const sample = buildSampleData(rLat, rLon)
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
  const sample = buildSampleData(rLat, rLon)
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
