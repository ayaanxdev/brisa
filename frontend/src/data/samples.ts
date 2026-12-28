import type {
  AqiInfo,
  CityPreset,
  CleanestWindow,
  CrisisPreset,
  CrisisPresetId,
  CurrentAirResponse,
  HotspotItem,
  HotspotsResponse,
  Pm25TrendPoint,
  PollutantSnapshot,
  RouteComparisonItem,
  RouteComparisonResponse,
  RouteSampledPoint,
  TravelMode,
  UsedStation,
} from '../types/air'
import {
  TRAVEL_MODE_VENTILATION_L_MIN,
  WHO_DAILY_INHALED_BUDGET_UG,
} from '../lib/exposurePhysics'
import { bearingDeg, haversineKm, isWithinUpwindCone } from '../lib/geo'

export const CITY_PRESETS: CityPreset[] = [
  {
    id: 'bengaluru',
    name: 'Bengaluru',
    subtitle: '12.9716° N, 77.5946° E',
    lat: 12.9716,
    lon: 77.5946,
    zoom: 11.2,
  },
  {
    id: 'delhi',
    name: 'Delhi',
    subtitle: '28.6139° N, 77.2090° E',
    lat: 28.6139,
    lon: 77.209,
    zoom: 10.6,
  },
]

export const CRISIS_PRESETS: CrisisPreset[] = [
  {
    id: 'delhi-grap4',
    name: 'Extreme Peak',
    shortName: 'Extreme Peak',
    summary: 'Delhi NCR · PM2.5 > 350 µg/m³ · EPA 500 cap · GRAP IV',
    lat: 28.6139,
    lon: 77.209,
    zoom: 10.6,
  },
  {
    id: 'bengaluru-inversion',
    name: 'Thermal Inversion',
    shortName: 'Thermal Inversion',
    summary: 'Bengaluru · PM2.5 ~115 µg/m³ · Calm morning inversion',
    lat: 12.9716,
    lon: 77.5946,
    zoom: 11.2,
  },
  {
    id: 'punjab-plume',
    name: 'Biomass Plume',
    shortName: 'Biomass Plume',
    summary: 'Punjab · Strong NW wind · Upwind FIRMS smoke plumes',
    lat: 30.3398,
    lon: 76.3869,
    zoom: 9.8,
  },
  {
    id: 'clean-monsoon',
    name: 'Monsoon Washout',
    shortName: 'Monsoon Washout',
    summary: 'Kochi · Post-rain washout · PM2.5 < 12 µg/m³',
    lat: 9.9312,
    lon: 76.2673,
    zoom: 11.0,
  },
]

interface RawSampleStation {
  station_id: string
  station_name: string
  lat: number
  lon: number
  pm25_ug_m3: number
  age_hours: number
  status: 'used' | 'excluded' | 'spike'
  reason?: string
}

interface RawSampleHotspot {
  latitude: number
  longitude: number
  brightness: number
  frp: number
  confidence: string
  acq_date: string
  acq_time: string
  satellite: string
}

interface ScenarioSampleSeed {
  id: CrisisPresetId
  center: { lat: number; lon: number }
  wind: { speed_ms: number; from_deg: number; temperature_c: number }
  pollutants: Omit<PollutantSnapshot, 'pm25_ug_m3'>
  trendProfile: {
    amplitude: number
    driftPerHour: number
    afternoonDip: number
  }
  indiaOfficialCompliant: boolean
  stations: RawSampleStation[]
  hotspots: RawSampleHotspot[]
}

const DELHI_GRAP4_SEED: ScenarioSampleSeed = {
  id: 'delhi-grap4',
  center: { lat: 28.6139, lon: 77.209 },
  wind: { speed_ms: 1.8, from_deg: 295, temperature_c: 13.4 },
  pollutants: {
    pm10_ug_m3: 542.0,
    o3_ug_m3: 32.4,
    no2_ug_m3: 94.5,
    so2_ug_m3: 26.8,
    co_mg_m3: 2.85,
  },
  trendProfile: {
    amplitude: 58,
    driftPerHour: -1.4,
    afternoonDip: 64,
  },
  indiaOfficialCompliant: true,
  stations: [
    {
      station_id: 'openaq-del-201',
      station_name: 'Mandir Marg',
      lat: 28.6364,
      lon: 77.201,
      pm25_ug_m3: 388.4,
      age_hours: 0.3,
      status: 'used',
    },
    {
      station_id: 'openaq-del-204',
      station_name: 'Pusa Road',
      lat: 28.6396,
      lon: 77.1462,
      pm25_ug_m3: 402.0,
      age_hours: 0.5,
      status: 'used',
    },
    {
      station_id: 'openaq-del-209',
      station_name: 'Punjabi Bagh',
      lat: 28.674,
      lon: 77.131,
      pm25_ug_m3: 426.5,
      age_hours: 0.6,
      status: 'used',
    },
    {
      station_id: 'openaq-del-212',
      station_name: 'R K Puram',
      lat: 28.5633,
      lon: 77.1869,
      pm25_ug_m3: 374.2,
      age_hours: 0.8,
      status: 'used',
    },
    {
      station_id: 'openaq-del-218',
      station_name: 'ITO Junction',
      lat: 28.6286,
      lon: 77.241,
      pm25_ug_m3: 396.8,
      age_hours: 0.4,
      status: 'used',
    },
    {
      station_id: 'openaq-del-221',
      station_name: 'Siri Fort',
      lat: 28.5504,
      lon: 77.2159,
      pm25_ug_m3: 369.5,
      age_hours: 1.1,
      status: 'used',
    },
    {
      station_id: 'openaq-del-224',
      station_name: 'Anand Vihar (Spike)',
      lat: 28.6476,
      lon: 77.3158,
      pm25_ug_m3: 1310.0,
      age_hours: 0.4,
      status: 'spike',
      reason: 'exceeds_3x_median_and_25_ug_m3',
    },
    {
      station_id: 'openaq-del-229',
      station_name: 'Okhla Phase-2 (Stale 8.4h)',
      lat: 28.5308,
      lon: 77.2713,
      pm25_ug_m3: 318.0,
      age_hours: 8.4,
      status: 'excluded',
      reason: 'stale_or_invalid',
    },
  ],
  hotspots: [
    {
      latitude: 28.742,
      longitude: 76.945,
      brightness: 342.6,
      frp: 42.8,
      confidence: 'high',
      acq_date: '2026-12-16',
      acq_time: '0815',
      satellite: 'NOAA-20',
    },
    {
      latitude: 28.685,
      longitude: 76.992,
      brightness: 334.9,
      frp: 29.4,
      confidence: 'high',
      acq_date: '2026-12-16',
      acq_time: '0815',
      satellite: 'NOAA-20',
    },
    {
      latitude: 28.504,
      longitude: 77.418,
      brightness: 320.4,
      frp: 14.1,
      confidence: 'nominal',
      acq_date: '2026-12-15',
      acq_time: '2110',
      satellite: 'NOAA-20',
    },
  ],
}

const BENGALURU_INVERSION_SEED: ScenarioSampleSeed = {
  id: 'bengaluru-inversion',
  center: { lat: 12.9716, lon: 77.5946 },
  wind: { speed_ms: 0.9, from_deg: 75, temperature_c: 17.8 },
  pollutants: {
    pm10_ug_m3: 178.0,
    o3_ug_m3: 46.2,
    no2_ug_m3: 64.0,
    so2_ug_m3: 14.5,
    co_mg_m3: 1.38,
  },
  trendProfile: {
    amplitude: 28,
    driftPerHour: -0.6,
    afternoonDip: 36,
  },
  indiaOfficialCompliant: true,
  stations: [
    {
      station_id: 'openaq-blr-104',
      station_name: 'City Railway Station',
      lat: 12.9762,
      lon: 77.5698,
      pm25_ug_m3: 118.4,
      age_hours: 0.4,
      status: 'used',
    },
    {
      station_id: 'openaq-blr-109',
      station_name: 'Bapuji Nagar',
      lat: 12.9518,
      lon: 77.5396,
      pm25_ug_m3: 114.2,
      age_hours: 0.7,
      status: 'used',
    },
    {
      station_id: 'openaq-blr-112',
      station_name: 'BTM Layout',
      lat: 12.9166,
      lon: 77.6101,
      pm25_ug_m3: 111.6,
      age_hours: 0.9,
      status: 'used',
    },
    {
      station_id: 'openaq-blr-118',
      station_name: 'Hebbal',
      lat: 13.0358,
      lon: 77.597,
      pm25_ug_m3: 106.8,
      age_hours: 1.1,
      status: 'used',
    },
    {
      station_id: 'openaq-blr-121',
      station_name: 'Silk Board',
      lat: 12.9177,
      lon: 77.6238,
      pm25_ug_m3: 124.5,
      age_hours: 0.5,
      status: 'used',
    },
    {
      station_id: 'openaq-blr-127',
      station_name: 'Peenya Industrial (Spike)',
      lat: 13.0285,
      lon: 77.5197,
      pm25_ug_m3: 396.0,
      age_hours: 0.5,
      status: 'spike',
      reason: 'exceeds_3x_median_and_25_ug_m3',
    },
    {
      station_id: 'openaq-blr-133',
      station_name: 'Whitefield (Stale 7.6h)',
      lat: 12.9698,
      lon: 77.7499,
      pm25_ug_m3: 98.0,
      age_hours: 7.6,
      status: 'excluded',
      reason: 'stale_or_invalid',
    },
  ],
  hotspots: [
    {
      latitude: 12.845,
      longitude: 77.362,
      brightness: 314.2,
      frp: 11.4,
      confidence: 'nominal',
      acq_date: '2026-12-16',
      acq_time: '0645',
      satellite: 'NOAA-20',
    },
  ],
}

const PUNJAB_PLUME_SEED: ScenarioSampleSeed = {
  id: 'punjab-plume',
  center: { lat: 30.3398, lon: 76.3869 },
  wind: { speed_ms: 7.4, from_deg: 315, temperature_c: 19.2 },
  pollutants: {
    pm10_ug_m3: 342.0,
    o3_ug_m3: 51.8,
    no2_ug_m3: 52.4,
    so2_ug_m3: 21.2,
    co_mg_m3: 2.14,
  },
  trendProfile: {
    amplitude: 42,
    driftPerHour: -0.9,
    afternoonDip: 48,
  },
  indiaOfficialCompliant: true,
  stations: [
    {
      station_id: 'openaq-pb-301',
      station_name: 'Patiala Model Town',
      lat: 30.348,
      lon: 76.378,
      pm25_ug_m3: 224.0,
      age_hours: 0.4,
      status: 'used',
    },
    {
      station_id: 'openaq-pb-305',
      station_name: 'Nabha Upwind',
      lat: 30.3752,
      lon: 76.152,
      pm25_ug_m3: 258.5,
      age_hours: 0.6,
      status: 'used',
    },
    {
      station_id: 'openaq-pb-309',
      station_name: 'Sangrur Corridor',
      lat: 30.482,
      lon: 76.114,
      pm25_ug_m3: 271.0,
      age_hours: 0.8,
      status: 'used',
    },
    {
      station_id: 'openaq-pb-314',
      station_name: 'Rajpura Receptor',
      lat: 30.4785,
      lon: 76.594,
      pm25_ug_m3: 198.4,
      age_hours: 0.7,
      status: 'used',
    },
    {
      station_id: 'openaq-pb-319',
      station_name: 'Khanna (Stale 8.9h)',
      lat: 30.7058,
      lon: 76.2219,
      pm25_ug_m3: 215.0,
      age_hours: 8.9,
      status: 'excluded',
      reason: 'stale_or_invalid',
    },
  ],
  hotspots: [
    {
      latitude: 30.445,
      longitude: 76.265,
      brightness: 356.2,
      frp: 68.4,
      confidence: 'high',
      acq_date: '2026-12-16',
      acq_time: '0820',
      satellite: 'NOAA-20',
    },
    {
      latitude: 30.512,
      longitude: 76.21,
      brightness: 364.8,
      frp: 84.2,
      confidence: 'high',
      acq_date: '2026-12-16',
      acq_time: '0820',
      satellite: 'NOAA-20',
    },
    {
      latitude: 30.49,
      longitude: 76.145,
      brightness: 348.5,
      frp: 56.9,
      confidence: 'high',
      acq_date: '2026-12-16',
      acq_time: '0822',
      satellite: 'NOAA-20',
    },
    {
      latitude: 30.568,
      longitude: 76.182,
      brightness: 369.1,
      frp: 92.5,
      confidence: 'high',
      acq_date: '2026-12-16',
      acq_time: '0822',
      satellite: 'NOAA-20',
    },
    {
      latitude: 30.412,
      longitude: 76.198,
      brightness: 341.0,
      frp: 49.1,
      confidence: 'nominal',
      acq_date: '2026-12-16',
      acq_time: '0824',
      satellite: 'NOAA-20',
    },
    {
      latitude: 30.22,
      longitude: 76.51,
      brightness: 324.6,
      frp: 22.3,
      confidence: 'nominal',
      acq_date: '2026-12-16',
      acq_time: '0735',
      satellite: 'NOAA-20',
    },
  ],
}

const CLEAN_MONSOON_SEED: ScenarioSampleSeed = {
  id: 'clean-monsoon',
  center: { lat: 9.9312, lon: 76.2673 },
  wind: { speed_ms: 6.2, from_deg: 235, temperature_c: 25.4 },
  pollutants: {
    pm10_ug_m3: 19.5,
    o3_ug_m3: 28.0,
    no2_ug_m3: 12.6,
    so2_ug_m3: 4.2,
    co_mg_m3: 0.24,
  },
  trendProfile: {
    amplitude: 2.4,
    driftPerHour: -0.04,
    afternoonDip: 2.1,
  },
  indiaOfficialCompliant: true,
  stations: [
    {
      station_id: 'openaq-cok-401',
      station_name: 'MG Road Kochi',
      lat: 9.973,
      lon: 76.2832,
      pm25_ug_m3: 8.6,
      age_hours: 0.3,
      status: 'used',
    },
    {
      station_id: 'openaq-cok-404',
      station_name: 'Vyttila Hub',
      lat: 9.9682,
      lon: 76.3183,
      pm25_ug_m3: 9.4,
      age_hours: 0.5,
      status: 'used',
    },
    {
      station_id: 'openaq-cok-408',
      station_name: 'Ernakulam South',
      lat: 9.9565,
      lon: 76.2918,
      pm25_ug_m3: 8.1,
      age_hours: 0.6,
      status: 'used',
    },
    {
      station_id: 'openaq-cok-411',
      station_name: 'Fort Kochi',
      lat: 9.9658,
      lon: 76.2421,
      pm25_ug_m3: 7.4,
      age_hours: 0.4,
      status: 'used',
    },
    {
      station_id: 'openaq-cok-417',
      station_name: 'Eloor Industrial (Stale 7.3h)',
      lat: 10.0752,
      lon: 76.2981,
      pm25_ug_m3: 14.2,
      age_hours: 7.3,
      status: 'excluded',
      reason: 'stale_or_invalid',
    },
  ],
  hotspots: [],
}

const SCENARIO_SEEDS: Record<CrisisPresetId, ScenarioSampleSeed> = {
  'delhi-grap4': DELHI_GRAP4_SEED,
  'bengaluru-inversion': BENGALURU_INVERSION_SEED,
  'punjab-plume': PUNJAB_PLUME_SEED,
  'clean-monsoon': CLEAN_MONSOON_SEED,
}

type BreakpointRow = [number, number, number, number]

const CPCB_PM25_TABLE: BreakpointRow[] = [
  [0.0, 30.0, 0, 50],
  [30.1, 60.0, 51, 100],
  [60.1, 90.0, 101, 200],
  [90.1, 120.0, 201, 300],
  [120.1, 250.0, 301, 400],
  [250.1, 500.0, 401, 500],
]

const US_EPA_PM25_2024_TABLE: BreakpointRow[] = [
  [0.0, 9.0, 0, 50],
  [9.1, 35.4, 51, 100],
  [35.5, 55.4, 101, 150],
  [55.5, 125.4, 151, 200],
  [125.5, 225.4, 201, 300],
  [225.5, 325.4, 301, 500],
]

function interpolateAqi(value: number, table: BreakpointRow[]): number {
  if (value < 0) return 0
  for (let i = 0; i < table.length; i += 1) {
    const [cLow, cHigh, iLow, iHigh] = table[i]
    if (value >= cLow && value <= cHigh) {
      if (cHigh === cLow) return iHigh
      return Math.round(((iHigh - iLow) / (cHigh - cLow)) * (value - cLow) + iLow)
    }
    if (i + 1 < table.length) {
      const [nextCLow, , nextILow] = table[i + 1]
      if (value > cHigh && value < nextCLow) {
        return Math.round(
          ((nextILow - iHigh) / (nextCLow - cHigh)) * (value - cHigh) + iHigh,
        )
      }
    }
  }
  return 500
}

function computeDualAqiFromPm25(
  pm25: number,
  indiaOfficialCompliant: boolean,
): AqiInfo {
  const indiaNaqi = interpolateAqi(pm25, CPCB_PM25_TABLE)
  const indiaCategory =
    indiaNaqi <= 50
      ? 'Good'
      : indiaNaqi <= 100
        ? 'Satisfactory'
        : indiaNaqi <= 200
          ? 'Moderate'
          : indiaNaqi <= 300
            ? 'Poor'
            : indiaNaqi <= 400
              ? 'Very Poor'
              : 'Severe'

  const estimatedGrapStage =
    indiaNaqi > 450
      ? 'Stage IV (Severe+)'
      : indiaNaqi > 400
        ? 'Stage III (Severe)'
        : indiaNaqi > 300
          ? 'Stage II (Very Poor)'
          : indiaNaqi > 200
            ? 'Stage I (Poor)'
            : 'None'

  const truncated = Math.floor(pm25 * 10) / 10
  const usEpaAqi =
    truncated > 325.4 ? 500 : interpolateAqi(truncated, US_EPA_PM25_2024_TABLE)
  const usEpaCategory =
    usEpaAqi <= 50
      ? 'Good'
      : usEpaAqi <= 100
        ? 'Moderate'
        : usEpaAqi <= 150
          ? 'Unhealthy for Sensitive Groups'
          : usEpaAqi <= 200
            ? 'Unhealthy'
            : usEpaAqi <= 300
              ? 'Very Unhealthy'
              : 'Hazardous'

  return {
    india_naqi: indiaNaqi,
    india_category: indiaCategory,
    india_prominent_pollutant: 'PM2.5',
    india_official_compliant: indiaOfficialCompliant,
    estimated_grap_stage: estimatedGrapStage,
    us_epa_aqi: usEpaAqi,
    us_epa_category: usEpaCategory,
  }
}

function selectSeed(
  lat: number,
  lon: number,
  presetId?: CrisisPresetId | null,
): { seed: ScenarioSampleSeed; distToCenter: number } {
  if (presetId && SCENARIO_SEEDS[presetId]) {
    const seed = SCENARIO_SEEDS[presetId]
    return {
      seed,
      distToCenter: haversineKm(lat, lon, seed.center.lat, seed.center.lon),
    }
  }

  let bestSeed = BENGALURU_INVERSION_SEED
  let bestDist = Number.POSITIVE_INFINITY
  for (const seed of Object.values(SCENARIO_SEEDS)) {
    const dist = haversineKm(lat, lon, seed.center.lat, seed.center.lon)
    if (dist < bestDist) {
      bestDist = dist
      bestSeed = seed
    }
  }
  return { seed: bestSeed, distToCenter: bestDist }
}

/**
 * Generates deterministic, math-accurate sample fallback payloads for any queried coordinate
 * or named crisis replay preset, running the exact same wind-aware IDW fusion math as
 * backend/app/core/fusion.py and dual AQI breakpoints as backend/app/core/aqi.py.
 */
export function buildSampleData(
  lat: number,
  lon: number,
  presetId?: CrisisPresetId | null,
): {
  air: CurrentAirResponse
  hotspots: HotspotsResponse
} {
  const { seed, distToCenter } = selectSeed(lat, lon, presetId)

  // Shift sample stations relative to clicked coordinate if far from seed center so
  // clicking anywhere outside preset cities still demonstrates the spatial fusion math.
  const dLat = distToCenter > 55 ? lat - seed.center.lat : 0
  const dLon = distToCenter > 55 ? lon - seed.center.lon : 0

  const speedFactor = Math.min(1, seed.wind.speed_ms / 5)

  const usedRaw = seed.stations.filter((s) => s.status === 'used')
  const usedWithWeights = usedRaw.map((s) => {
    const sLat = s.lat + dLat
    const sLon = s.lon + dLon
    const dist = haversineKm(lat, lon, sLat, sLon)
    const baseW = 1 / (dist + 0.5) ** 2
    const brng = bearingDeg(lat, lon, sLat, sLon)
    const diff = Math.abs(
      (((brng - seed.wind.from_deg + 180) % 360) + 360) % 360 - 180,
    )
    const upwindAlignment = Math.max(0, Math.cos((diff * Math.PI) / 180))
    const windBoost = 1 + 0.6 * upwindAlignment * speedFactor
    const w = baseW * windBoost
    return {
      station_id: s.station_id,
      station_name: s.station_name,
      distance_km: Number(dist.toFixed(2)),
      age_hours: s.age_hours,
      pm25_ug_m3: s.pm25_ug_m3,
      weight: Number(w.toFixed(4)),
      rawWeight: w,
      lat: Number(sLat.toFixed(4)),
      lon: Number(sLon.toFixed(4)),
    }
  })

  const totalW = usedWithWeights.reduce((acc, s) => acc + s.rawWeight, 0)
  const fused =
    usedWithWeights.reduce((acc, s) => acc + s.rawWeight * s.pm25_ug_m3, 0) /
    totalW
  const weightedVar =
    usedWithWeights.reduce(
      (acc, s) => acc + s.rawWeight * (s.pm25_ug_m3 - fused) ** 2,
      0,
    ) / totalW
  const nearestKm = Math.min(...usedWithWeights.map((s) => s.distance_km))
  const uncertainty = Math.sqrt(weightedVar) + 1.5 * (nearestKm / 10) + 2.0

  const usedStations: UsedStation[] = usedWithWeights
    .map(({ rawWeight, ...rest }) => ({
      ...rest,
      weight_share: Number((rawWeight / totalW).toFixed(3)),
    }))
    .sort((a, b) => b.weight_share - a.weight_share)

  const sortedUsedVals = [...usedStations]
    .map((s) => s.pm25_ug_m3)
    .sort((a, b) => a - b)
  const mid = Math.floor(sortedUsedVals.length / 2)
  const medianPm25 =
    sortedUsedVals.length % 2 === 1
      ? sortedUsedVals[mid]
      : 0.5 * (sortedUsedVals[mid - 1] + sortedUsedVals[mid])

  const excludedStations = seed.stations
    .filter((s) => s.status === 'excluded')
    .map((s) => {
      const sLat = s.lat + dLat
      const sLon = s.lon + dLon
      return {
        station_id: s.station_id,
        station_name: s.station_name,
        distance_km: Number(haversineKm(lat, lon, sLat, sLon).toFixed(2)),
        age_hours: s.age_hours,
        reason: s.reason ?? 'stale_or_invalid',
        pm25_ug_m3: s.pm25_ug_m3,
        lat: Number(sLat.toFixed(4)),
        lon: Number(sLon.toFixed(4)),
      }
    })

  const spikeRejections = seed.stations
    .filter((s) => s.status === 'spike')
    .map((s) => {
      const sLat = s.lat + dLat
      const sLon = s.lon + dLon
      return {
        station_id: s.station_id,
        station_name: s.station_name,
        distance_km: Number(haversineKm(lat, lon, sLat, sLon).toFixed(2)),
        pm25_ug_m3: s.pm25_ug_m3,
        median_pm25: Number(medianPm25.toFixed(2)),
        reason: s.reason ?? 'exceeds_3x_median_and_25_ug_m3',
        age_hours: s.age_hours,
        lat: Number(sLat.toFixed(4)),
        lon: Number(sLon.toFixed(4)),
      }
    })

  const hotspotItems: HotspotItem[] = seed.hotspots
    .map((h) => {
      const hLat = Number((h.latitude + dLat).toFixed(4))
      const hLon = Number((h.longitude + dLon).toFixed(4))
      const dist = Number(haversineKm(lat, lon, hLat, hLon).toFixed(2))
      const brng = Number(bearingDeg(lat, lon, hLat, hLon).toFixed(1))
      const upwind = isWithinUpwindCone(
        lat,
        lon,
        hLat,
        hLon,
        seed.wind.from_deg,
        60,
      )
      return {
        longitude: hLon,
        latitude: hLat,
        brightness: h.brightness,
        frp: h.frp,
        confidence: h.confidence,
        acq_date: h.acq_date,
        acq_time: h.acq_time,
        satellite: h.satellite,
        distance_km: dist,
        bearing_from_target_deg: brng,
        is_upwind: upwind,
      }
    })
    .sort((a, b) => a.distance_km - b.distance_km)

  const upwindHotspots = hotspotItems.filter((h) => h.is_upwind)
  const frps = hotspotItems.map((h) => h.frp ?? 0)
  const roundedFused = Number(fused.toFixed(2))
  const { trend48h, cleanestWindow } = buildSampleTrendAndCleanestWindow(
    roundedFused,
    seed.trendProfile,
  )

  return {
    air: {
      coordinates: { lat: Number(lat.toFixed(4)), lon: Number(lon.toFixed(4)) },
      source_type: 'live_fused',
      cache_hit: false,
      pm25_ug_m3: roundedFused,
      pm25_uncertainty_ug_m3: Number(uncertainty.toFixed(2)),
      pm10_ug_m3: seed.pollutants.pm10_ug_m3,
      pollutants: {
        pm25_ug_m3: roundedFused,
        ...seed.pollutants,
      },
      pm25_trend_48h: trend48h,
      cleanest_window_24h: cleanestWindow,
      wind: seed.wind,
      aqi: computeDualAqiFromPm25(roundedFused, seed.indiaOfficialCompliant),
      provenance: {
        used_stations: usedStations,
        excluded_stations: excludedStations,
        spike_rejections: spikeRejections,
      },
      thermal_hotspots: {
        count_50km: hotspotItems.length,
        upwind_count: upwindHotspots.length,
        nearest_km: hotspotItems[0]?.distance_km ?? null,
        max_frp_mw: frps.length ? Math.max(...frps) : null,
      },
    },
    hotspots: {
      coordinates: { lat: Number(lat.toFixed(4)), lon: Number(lon.toFixed(4)) },
      radius_km: 50,
      days: 2,
      count: hotspotItems.length,
      hotspots: hotspotItems,
    },
  }
}

const IST_OFFSET_MS = 330 * 60_000

function formatHourIsoIst(istPseudoUtcDate: Date): string {
  const yyyy = istPseudoUtcDate.getUTCFullYear()
  const mm = String(istPseudoUtcDate.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(istPseudoUtcDate.getUTCDate()).padStart(2, '0')
  const hh = String(istPseudoUtcDate.getUTCHours()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}T${hh}:00`
}

function buildSampleTrendAndCleanestWindow(
  basePm25: number,
  profile: ScenarioSampleSeed['trendProfile'],
): {
  trend48h: Pm25TrendPoint[]
  cleanestWindow: CleanestWindow | null
} {
  // Compute Indian preset diurnal timelines in fixed IST (UTC+05:30) regardless of browser TZ.
  const nowAnchor = new Date(Date.now() + IST_OFFSET_MS)
  nowAnchor.setUTCMinutes(0, 0, 0)
  const trend48h: Pm25TrendPoint[] = []

  // Build 48 hourly points: -23h .. 0h (observed) and +1h .. +24h (forecast)
  for (let offset = -23; offset <= 24; offset += 1) {
    const dt = new Date(nowAnchor.getTime() + offset * 3_600_000)
    const hour = dt.getUTCHours()
    // Diurnal boundary-layer cycle: peak near 07:00 & 22:00, dip around 15:00
    const diurnal =
      Math.cos(((hour - 7) / 24) * Math.PI * 2) * profile.amplitude * 0.55 +
      Math.cos(((hour - 22) / 24) * Math.PI * 2) * profile.amplitude * 0.45
    const afternoonWash = Math.exp(-((hour - 15) ** 2) / 9) * profile.afternoonDip
    const pm25 = Math.max(
      2.5,
      basePm25 + diurnal - afternoonWash + offset * profile.driftPerHour,
    )
    trend48h.push({
      time: formatHourIsoIst(dt),
      pm25_ug_m3: Number(pm25.toFixed(1)),
      is_forecast: offset > 0,
    })
  }

  // Anchor index 23 = "now"; bound rolling 2-hour windows so end_time <= +24h (indices 23..45)
  const nowIndex = 23
  let bestIdx = -1
  let bestAvg = Number.POSITIVE_INFINITY
  for (let i = nowIndex; i < trend48h.length - 2; i += 1) {
    const avg = (trend48h[i].pm25_ug_m3 + trend48h[i + 1].pm25_ug_m3) / 2
    if (avg < bestAvg) {
      bestAvg = avg
      bestIdx = i
    }
  }

  if (bestIdx < 0) {
    return { trend48h, cleanestWindow: null }
  }

  const endDt = new Date(
    nowAnchor.getTime() + (bestIdx - nowIndex + 2) * 3_600_000,
  )
  return {
    trend48h,
    cleanestWindow: {
      start_time: trend48h[bestIdx].time,
      end_time: formatHourIsoIst(endDt),
      avg_pm25_ug_m3: Number(bestAvg.toFixed(1)),
      hours_ahead: bestIdx - nowIndex,
    },
  }
}

function sampleSimulatedArc(
  originLat: number,
  originLon: number,
  destLat: number,
  destLon: number,
  lateralKm: number,
  perpLatPerKm: number,
  perpLonPerKm: number,
  segments = 10,
): [number, number][] {
  const coords: [number, number][] = []
  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments
    const arc = Math.sin(t * Math.PI) * lateralKm
    const lat = originLat + (destLat - originLat) * t + arc * perpLatPerKm
    const lon = originLon + (destLon - originLon) * t + arc * perpLonPerKm
    coords.push([Number(lon.toFixed(5)), Number(lat.toFixed(5))])
  }
  return coords
}

function samplePointsAlongLineString(
  coords: [number, number][],
  count = 5,
): [number, number][] {
  const cum = [0]
  for (let i = 1; i < coords.length; i += 1) {
    const [lon1, lat1] = coords[i - 1]
    const [lon2, lat2] = coords[i]
    cum.push(cum[cum.length - 1] + haversineKm(lat1, lon1, lat2, lon2))
  }
  const totalKm = cum[cum.length - 1]
  if (totalKm <= 0) return Array.from({ length: count }, () => [coords[0][1], coords[0][0]])
  const pts: [number, number][] = []
  let seg = 0
  for (let k = 0; k < count; k += 1) {
    const targetD = totalKm * (k / (count - 1))
    while (seg < coords.length - 2 && cum[seg + 1] < targetD) {
      seg += 1
    }
    const segLen = cum[seg + 1] - cum[seg]
    const frac = segLen <= 0 ? 0 : Math.min(1, Math.max(0, (targetD - cum[seg]) / segLen))
    const lat = coords[seg][1] + frac * (coords[seg + 1][1] - coords[seg][1])
    const lon = coords[seg][0] + frac * (coords[seg + 1][0] - coords[seg][0])
    pts.push([Number(lat.toFixed(5)), Number(lon.toFixed(5))])
  }
  return pts
}

/**
 * Generates 2 deterministic simulated corridors (Fastest arterial vs. Cleanest detour)
 * aligned with the active Stress-Test Lab scenario wind/plume field.
 */
export function buildSampleRouteComparison(
  originLat: number,
  originLon: number,
  destLat: number,
  destLon: number,
  travelMode: TravelMode,
  presetId?: CrisisPresetId | null,
): RouteComparisonResponse {
  const midLat = (originLat + destLat) / 2
  const midLon = (originLon + destLon) / 2
  const { seed, distToCenter } = selectSeed(midLat, midLon, presetId)

  const dLatShift = distToCenter > 55 ? midLat - seed.center.lat : 0
  const dLonShift = distToCenter > 55 ? midLon - seed.center.lon : 0
  const usedStations = seed.stations.filter((s) => s.status === 'used')
  const speedFactor = Math.min(1, seed.wind.speed_ms / 5)

  const straightKm = Math.max(0.15, haversineKm(originLat, originLon, destLat, destLon))
  const cosLat = Math.max(0.2, Math.cos((midLat * Math.PI) / 180))
  const dxKm = (destLon - originLon) * 111.32 * cosLat
  const dyKm = (destLat - originLat) * 110.57
  const vecLenKm = Math.max(0.1, Math.hypot(dxKm, dyKm))

  // Unit perpendicular vector in km-space (lat/lon per km)
  const uxKm = -dyKm / vecLenKm
  const uyKm = dxKm / vecLenKm
  const windRad = (seed.wind.from_deg * Math.PI) / 180
  const windVecX = Math.sin(windRad)
  const windVecY = Math.cos(windRad)
  const cleanSign = uxKm * windVecX + uyKm * windVecY >= 0 ? -1 : 1

  const perpLatPerKm = (uyKm * cleanSign) / 110.57
  const perpLonPerKm = (uxKm * cleanSign) / (111.32 * cosLat)

  const evalPointPm25 = (lat: number, lon: number, corridorFactor: number): number => {
    let wSum = 0
    let valSum = 0
    for (const s of usedStations) {
      const sLat = s.lat + dLatShift
      const sLon = s.lon + dLonShift
      const dist = haversineKm(lat, lon, sLat, sLon)
      const baseW = 1 / (dist + 0.5) ** 2
      const brng = bearingDeg(lat, lon, sLat, sLon)
      const diff = Math.abs(
        (((brng - seed.wind.from_deg + 180) % 360) + 360) % 360 - 180,
      )
      const upwindAlign = Math.max(0, Math.cos((diff * Math.PI) / 180))
      const w = baseW * (1 + 0.6 * upwindAlign * speedFactor)
      wSum += w
      valSum += w * s.pm25_ug_m3
    }
    const basePm = wSum > 0 ? valSum / wSum : 45
    const plumeBoost = seed.hotspots.reduce((acc, h) => {
      const hLat = h.latitude + dLatShift
      const hLon = h.longitude + dLonShift
      const d = haversineKm(lat, lon, hLat, hLon)
      const upwind = isWithinUpwindCone(lat, lon, hLat, hLon, seed.wind.from_deg, 60)
      return acc + (upwind ? 18 : 5) * Math.exp(-(d * d) / 64)
    }, 0)
    return Math.max(3, (basePm + plumeBoost) * corridorFactor)
  }

  const speedKmh = travelMode === 'foot' ? 4.6 : 15.8
  const ventLMin = TRAVEL_MODE_VENTILATION_L_MIN[travelMode]

  const specs = [
    {
      id: 'route-0',
      lateralKm: -0.09 * straightKm,
      distanceScale: 1.1,
      corridorFactor: 1.14,
    },
    {
      id: 'route-1',
      lateralKm: 0.25 * straightKm,
      distanceScale: 1.24,
      corridorFactor: 0.78,
    },
  ]

  const rawRoutes = specs.map((spec) => {
    const coordinates = sampleSimulatedArc(
      originLat,
      originLon,
      destLat,
      destLon,
      spec.lateralKm,
      perpLatPerKm,
      perpLonPerKm,
    )
    const sampleCoords = samplePointsAlongLineString(coordinates, 5)
    const sampledPoints: RouteSampledPoint[] = sampleCoords.map(([pLat, pLon], i) => {
      // Strongest spatial divergence in the middle of the corridor
      const midWeight = Math.sin((i / (sampleCoords.length - 1)) * Math.PI)
      const localFactor = 1 + (spec.corridorFactor - 1) * (0.35 + 0.65 * midWeight)
      return {
        lat: pLat,
        lon: pLon,
        pm25_ug_m3: Number(evalPointPm25(pLat, pLon, localFactor).toFixed(2)),
      }
    })
    const distanceKm = Number((straightKm * spec.distanceScale).toFixed(2))
    const durationMin = Number(((distanceKm / speedKmh) * 60).toFixed(1))
    const avgPm25 =
      sampledPoints.reduce((acc, pt) => acc + pt.pm25_ug_m3, 0) / sampledPoints.length
    const peakPm25 = Math.max(...sampledPoints.map((pt) => pt.pm25_ug_m3))
    const inhaledUg = avgPm25 * ((ventLMin * durationMin) / 1000)
    const whoPct = (inhaledUg / WHO_DAILY_INHALED_BUDGET_UG) * 100
    return {
      id: spec.id,
      distance_km: distanceKm,
      duration_min: durationMin,
      avg_pm25_ug_m3: Number(avgPm25.toFixed(2)),
      peak_pm25_ug_m3: Number(peakPm25.toFixed(2)),
      inhaled_ug_pm25: Number(inhaledUg.toFixed(2)),
      who_daily_dose_pct: Number(whoPct.toFixed(1)),
      rawInhaled: inhaledUg,
      source_type: 'simulated' as const,
      geometry: {
        type: 'LineString' as const,
        coordinates,
      },
      sampled_points: sampledPoints,
    }
  })

  const fastestIdx = rawRoutes[0].duration_min <= rawRoutes[1].duration_min ? 0 : 1
  const cleanestIdx = rawRoutes[0].rawInhaled <= rawRoutes[1].rawInhaled ? 0 : 1

  const routes: RouteComparisonItem[] = rawRoutes.map(({ rawInhaled: _raw, ...rest }, idx) => ({
    ...rest,
    is_fastest: idx === fastestIdx,
    is_cleanest: idx === cleanestIdx,
  }))

  const fastest = rawRoutes[fastestIdx]
  const cleanest = rawRoutes[cleanestIdx]
  const extraDurationMin = Number(
    (cleanest.duration_min - fastest.duration_min).toFixed(1),
  )
  const doseReductionPct =
    fastest.rawInhaled > 0
      ? Number(
          (((fastest.rawInhaled - cleanest.rawInhaled) / fastest.rawInhaled) * 100).toFixed(1),
        )
      : 0

  return {
    origin: { lat: Number(originLat.toFixed(5)), lon: Number(originLon.toFixed(5)) },
    destination: { lat: Number(destLat.toFixed(5)), lon: Number(destLon.toFixed(5)) },
    mode: travelMode,
    ventilation_l_min: ventLMin,
    who_daily_budget_ug: WHO_DAILY_INHALED_BUDGET_UG,
    alternatives_available: true,
    fastest_route_id: fastest.id,
    cleanest_route_id: cleanest.id,
    dose_reduction_pct: doseReductionPct,
    extra_duration_min: extraDurationMin,
    source_type: 'simulated',
    osrm_cache_hit: false,
    attribution: 'Simulated corridor replay · OpenStreetMap / FOSSGIS routing offline',
    routes,
  }
}
