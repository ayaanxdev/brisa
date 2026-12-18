export interface Coordinates {
  lat: number
  lon: number
}

export type SourceType = 'live_fused' | 'regional_estimate' | 'unavailable'

export interface WindInfo {
  speed_ms: number | null
  from_deg: number | null
  temperature_c: number | null
}

export interface AqiInfo {
  india_naqi: number | null
  india_category: string | null
  india_prominent_pollutant: string | null
  india_official_compliant: boolean
  estimated_grap_stage: string | null
  us_epa_aqi: number | null
  us_epa_category: string
}

export interface UsedStation {
  station_id: string
  station_name: string
  distance_km: number
  age_hours: number
  pm25_ug_m3: number
  weight: number
  weight_share: number
  lat?: number
  lon?: number
}

export interface ExcludedStation {
  station_id: string
  station_name: string
  distance_km: number
  age_hours: number
  reason: string
  pm25_ug_m3?: number
  lat?: number
  lon?: number
}

export interface SpikeRejection {
  station_id: string
  station_name: string
  distance_km: number
  pm25_ug_m3: number
  median_pm25: number
  reason: string
  age_hours?: number
  lat?: number
  lon?: number
}

export interface ProvenanceInfo {
  used_stations: UsedStation[]
  excluded_stations: ExcludedStation[]
  spike_rejections: SpikeRejection[]
}

export interface ThermalHotspotsSummary {
  count_50km: number
  upwind_count: number
  nearest_km: number | null
  max_frp_mw: number | null
}

export interface PollutantSnapshot {
  pm25_ug_m3: number | null
  pm10_ug_m3: number | null
  o3_ug_m3: number | null
  no2_ug_m3: number | null
  so2_ug_m3: number | null
  co_mg_m3: number | null
}

export interface Pm25TrendPoint {
  time: string
  pm25_ug_m3: number
  is_forecast: boolean
}

export interface CleanestWindow {
  start_time: string
  end_time: string
  avg_pm25_ug_m3: number
  hours_ahead: number
}

export interface CurrentAirResponse {
  coordinates: Coordinates
  source_type: SourceType
  cache_hit: boolean
  pm25_ug_m3: number | null
  pm25_uncertainty_ug_m3: number | null
  pm10_ug_m3?: number | null
  pollutants?: PollutantSnapshot
  pm25_trend_48h?: Pm25TrendPoint[]
  cleanest_window_24h?: CleanestWindow | null
  wind: WindInfo
  aqi: AqiInfo
  provenance: ProvenanceInfo
  thermal_hotspots: ThermalHotspotsSummary
}

export interface HotspotItem {
  longitude: number
  latitude: number
  brightness: number | null
  frp: number | null
  confidence: string | null
  acq_date: string | null
  acq_time: string | null
  satellite: string | null
  distance_km: number
  bearing_from_target_deg: number
  is_upwind: boolean
}

export interface HotspotsResponse {
  coordinates: Coordinates
  radius_km: number
  days: number
  count: number
  hotspots: HotspotItem[]
}

export interface HealthResponse {
  status: string
  service: string
  phase: string
}

export type DataSourceMode = 'auto' | 'live' | 'sample'

export interface EndpointTelemetry {
  endpoint: string
  method: 'GET'
  status: 'live' | 'sample' | 'error'
  httpStatus: number | null
  latencyMs: number
  cacheHit: boolean | null
  timestamp: string
  error?: string
}

export interface CityPreset {
  id: 'bengaluru' | 'delhi'
  name: string
  subtitle: string
  lat: number
  lon: number
  zoom: number
}

export type CrisisPresetId =
  | 'delhi-grap4'
  | 'bengaluru-inversion'
  | 'punjab-plume'
  | 'clean-monsoon'

export interface CrisisPreset {
  id: CrisisPresetId
  name: string
  shortName: string
  summary: string
  lat: number
  lon: number
  zoom: number
}

export interface ClaimGuardEvalSummary {
  suite: string
  mode: string
  generated_at: string
  total_cases: number
  passed_cases: number
  grounded_cases: number
  grounded_pass_count: number
  slot_verifier_pass_rate: number
  adversarial_cases: number
  adversarial_caught_count: number
  adversarial_catch_rate: number
  latency_ms: {
    p50: number
    mean: number
    max: number
  }
  languages: AdvisoryLanguage[]
}

export type AdvisoryLanguage = 'en' | 'hi' | 'hinglish' | 'kn'

export type AdvisoryGenerationMode = 'llm_verified' | 'deterministic_fallback'

export interface AirAdvisoryResponse {
  language: AdvisoryLanguage
  headline: string
  advisory: string
  actions: string[]
  verified_slots: Record<string, string | number | boolean | null>
  generation_mode: AdvisoryGenerationMode
  fallback_reason: string | null
}

export type TravelMode = 'foot' | 'bike'

export type RouteSourceType = 'live_fused' | 'cached' | 'fallback' | 'simulated'

export interface RouteSampledPoint {
  lat: number
  lon: number
  pm25_ug_m3: number
}

export interface RouteComparisonItem {
  id: string
  distance_km: number
  duration_min: number
  avg_pm25_ug_m3: number
  peak_pm25_ug_m3: number
  inhaled_ug_pm25: number
  who_daily_dose_pct: number
  is_fastest: boolean
  is_cleanest: boolean
  source_type: RouteSourceType
  geometry: {
    type: 'LineString'
    coordinates: [number, number][]
  }
  sampled_points: RouteSampledPoint[]
}

export interface RouteComparisonResponse {
  origin: Coordinates
  destination: Coordinates
  mode: TravelMode
  ventilation_l_min: number
  who_daily_budget_ug: number
  alternatives_available: boolean
  fastest_route_id: string
  cleanest_route_id: string
  dose_reduction_pct: number
  extra_duration_min: number
  source_type: RouteSourceType
  osrm_cache_hit: boolean
  attribution: string
  attribution_url?: string
  map_fix_url?: string
  routes: RouteComparisonItem[]
}

export interface PinnedPlace {
  id: string
  label: string
  lat: number
  lon: number
}

export interface GeocodeResult {
  label: string
  subtitle: string
  lat: number
  lon: number
}

export interface GeocodeResponse {
  query: string
  cache_hit: boolean
  count: number
  results: GeocodeResult[]
}
