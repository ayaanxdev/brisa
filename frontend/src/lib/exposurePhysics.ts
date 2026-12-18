/**
 * Pure atmospheric optics, respiratory dosimetry, and indoor mass-balance
 * physics engine for Brisa Phase 3B (and future route-exposure comparisons).
 * Zero DOM or framework dependencies.
 */

export const CLEAR_AIR_BASELINE_PM25 = 5.0
export const CLEAR_AIR_BASELINE_PM10 = 10.0
export const SAFE_INDOOR_THRESHOLD_UG_M3 = 15.0

// Koschmieder constant for 2% contrast threshold: -ln(0.02) ≈ 3.912
const KOSCHMIEDER_CONST = 3.912
// Clear-air Rayleigh scattering extinction at sea level (~550 nm) in km^-1
const RAYLEIGH_EXTINCTION_PER_KM = 0.013
// Effective mass extinction efficiencies in km^-1 per (ug/m^3)
// Derived from IMPROVE dry + moderate urban hygroscopic scattering
const FINE_PM25_EXTINCTION_COEFF = 0.0042
const COARSE_PM_EXTINCTION_COEFF = 0.0006
// Typical urban PM10-to-PM2.5 ratio fallback when PM10 reading is unavailable
const INFERRED_COARSE_TO_FINE_RATIO = 0.45

export type VisibilityCategory =
  | 'Crystal Clear'
  | 'Light Haze'
  | 'Moderate Haze'
  | 'Dense Smog'
  | 'Severe Whiteout'

export interface MieVisibilityResult {
  pm25Used: number
  pm10Used: number
  isClearAirBaseline: boolean
  pm10Inferred: boolean
  extinctionPerKm: number
  visualRangeKm: number
  contrastAttenuationFactor: number
  referenceDistanceKm: number
  visibilityCategory: VisibilityCategory
}

function sanitizeNonNegative(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null
  return Math.max(0, value)
}

function classifyVisibility(visualRangeKm: number): VisibilityCategory {
  if (visualRangeKm >= 25) return 'Crystal Clear'
  if (visualRangeKm >= 12) return 'Light Haze'
  if (visualRangeKm >= 5) return 'Moderate Haze'
  if (visualRangeKm >= 2) return 'Dense Smog'
  return 'Severe Whiteout'
}

/**
 * Beer-Lambert atmospheric contrast transmittance T(d) = exp(-b_ext * d).
 */
export function computeContrastTransmittance(
  extinctionPerKm: number,
  distanceKm: number,
): number {
  const b = Math.max(0, extinctionPerKm)
  const d = Math.max(0, distanceKm)
  return Math.exp(-b * d)
}

/**
 * Computes Mie + Rayleigh atmospheric extinction coefficient, Koschmieder
 * meteorological visual range (km), and contrast attenuation factor at a
 * reference distance (default 2.5 km urban horizon).
 */
export function computeMieVisibility(
  pm25_ug_m3: number | null | undefined,
  pm10_ug_m3?: number | null,
  referenceDistanceKm = 2.5,
): MieVisibilityResult {
  const cleanPm25 = sanitizeNonNegative(pm25_ug_m3)
  const cleanPm10 = sanitizeNonNegative(pm10_ug_m3)

  const isClearAirBaseline = cleanPm25 == null
  const pm25Used = cleanPm25 ?? CLEAR_AIR_BASELINE_PM25

  let pm10Used: number
  let pm10Inferred = false
  if (cleanPm10 != null) {
    pm10Used = Math.max(cleanPm10, pm25Used)
  } else if (isClearAirBaseline) {
    pm10Used = CLEAR_AIR_BASELINE_PM10
  } else {
    pm10Used = pm25Used * (1 + INFERRED_COARSE_TO_FINE_RATIO)
    pm10Inferred = true
  }

  const coarseMass = Math.max(0, pm10Used - pm25Used)
  const extinctionPerKm =
    RAYLEIGH_EXTINCTION_PER_KM +
    pm25Used * FINE_PM25_EXTINCTION_COEFF +
    coarseMass * COARSE_PM_EXTINCTION_COEFF

  const visualRangeKm = KOSCHMIEDER_CONST / extinctionPerKm
  const refDist = Math.max(0.1, referenceDistanceKm)
  const transmittance = computeContrastTransmittance(extinctionPerKm, refDist)
  const contrastAttenuationFactor = 1 - transmittance

  return {
    pm25Used,
    pm10Used,
    isClearAirBaseline,
    pm10Inferred,
    extinctionPerKm,
    visualRangeKm,
    contrastAttenuationFactor,
    referenceDistanceKm: refDist,
    visibilityCategory: classifyVisibility(visualRangeKm),
  }
}

export type ActivityLevel = 'resting' | 'walking' | 'running'
export type MaskType = 'none' | 'surgical' | 'n95'
export type ExposureTier =
  | 'Minimal'
  | 'Moderate'
  | 'Elevated'
  | 'High'
  | 'Severe'

/** Minute ventilation rates (L/min) for an average adult across exertion tiers. */
export const ACTIVITY_VENTILATION_L_MIN: Record<ActivityLevel, number> = {
  resting: 7.5,
  walking: 22.0,
  running: 55.0,
}

/** Effective fine-particulate filtration fractions accounting for real-world fit. */
export const MASK_FILTRATION_EFFICIENCY: Record<MaskType, number> = {
  none: 0,
  surgical: 0.5,
  n95: 0.95,
}

/** Alveolar + tracheobronchial PM2.5 deposition fraction by breathing pattern. */
const LUNG_DEPOSITION_FRACTION: Record<ActivityLevel, number> = {
  resting: 0.38,
  walking: 0.44,
  running: 0.5,
}

// Modeled 24h Reference (300 ug; WHO 15 ug/m^3 * assumed 20 m^3/day adult respiratory volume)
export const WHO_DAILY_INHALED_BUDGET_UG = 300

// Mirrored by backend/app/services/osrm.py (TRAVEL_MODE_VENTILATION_L_MIN)
export const TRAVEL_MODE_VENTILATION_L_MIN: Record<'foot' | 'bike', number> = {
  foot: ACTIVITY_VENTILATION_L_MIN.walking,
  bike: ACTIVITY_VENTILATION_L_MIN.running,
}

export interface LungDoseInput {
  pm25_ug_m3: number | null | undefined
  durationMin: number
  activity: ActivityLevel
  mask: MaskType
}

export interface LungDoseResult {
  pm25Used: number
  isClearAirBaseline: boolean
  durationMin: number
  activity: ActivityLevel
  mask: MaskType
  minuteVentilationLMin: number
  totalAirVolumeL: number
  maskFiltrationEfficiency: number
  depositionFraction: number
  inhaledPm25Ug: number
  retainedLungDoseUg: number
  whoDailyBudgetPct: number
  exposureTier: ExposureTier
}

function classifyExposureTier(inhaledUg: number): ExposureTier {
  if (inhaledUg < 25) return 'Minimal'
  if (inhaledUg < 75) return 'Moderate'
  if (inhaledUg < 150) return 'Elevated'
  if (inhaledUg < 300) return 'High'
  return 'Severe'
}

/**
 * Computes cumulative inhaled PM2.5 (ug) and retained lung dose (ug) over
 * a bounded exposure window (15–240 min).
 */
export function computeLungDose({
  pm25_ug_m3,
  durationMin,
  activity,
  mask,
}: LungDoseInput): LungDoseResult {
  const cleanPm25 = sanitizeNonNegative(pm25_ug_m3)
  const isClearAirBaseline = cleanPm25 == null
  const pm25Used = cleanPm25 ?? CLEAR_AIR_BASELINE_PM25

  const clampedDuration = Math.min(
    240,
    Math.max(15, Number.isFinite(durationMin) ? durationMin : 60),
  )
  const minuteVentilationLMin = ACTIVITY_VENTILATION_L_MIN[activity]
  const maskFiltrationEfficiency = MASK_FILTRATION_EFFICIENCY[mask]
  const depositionFraction = LUNG_DEPOSITION_FRACTION[activity]

  const totalAirVolumeL = minuteVentilationLMin * clampedDuration
  const totalAirVolumeM3 = totalAirVolumeL / 1000
  const penetration = 1 - maskFiltrationEfficiency
  const inhaledPm25Ug = pm25Used * totalAirVolumeM3 * penetration
  const retainedLungDoseUg = inhaledPm25Ug * depositionFraction
  const whoDailyBudgetPct = (inhaledPm25Ug / WHO_DAILY_INHALED_BUDGET_UG) * 100

  return {
    pm25Used,
    isClearAirBaseline,
    durationMin: clampedDuration,
    activity,
    mask,
    minuteVentilationLMin,
    totalAirVolumeL,
    maskFiltrationEfficiency,
    depositionFraction,
    inhaledPm25Ug,
    retainedLungDoseUg,
    whoDailyBudgetPct,
    exposureTier: classifyExposureTier(inhaledPm25Ug),
  }
}

export type WindowState = 'closed' | 'open'
export type PurifierCadrMode = 'off' | 'eco' | 'turbo'

// Reference indoor volume: 45 m^3 (~18 m^2 room with 2.5 m ceiling)
const ROOM_VOLUME_M3 = 45.0
// Natural PM2.5 surface deposition loss rate (h^-1)
const SURFACE_DEPOSITION_ACH = 0.2

const WINDOW_PARAMS: Record<
  WindowState,
  { achPerHour: number; penetrationFactor: number }
> = {
  closed: { achPerHour: 0.45, penetrationFactor: 0.72 },
  open: { achPerHour: 3.2, penetrationFactor: 0.96 },
}

const PURIFIER_CADR_M3_H: Record<PurifierCadrMode, number> = {
  off: 0,
  eco: 160,
  turbo: 380,
}

export interface IndoorDecayInput {
  outdoorPm25_ug_m3: number | null | undefined
  windowState: WindowState
  purifierMode: PurifierCadrMode
  initialIndoorPm25?: number
  durationMin?: number
  stepMin?: number
}

export interface IndoorDecayPoint {
  minute: number
  indoorPm25: number
}

export interface IndoorDecayResult {
  outdoorPm25Used: number
  isClearAirBaseline: boolean
  windowState: WindowState
  purifierMode: PurifierCadrMode
  initialIndoorPm25: number
  steadyStatePm25: number
  finalIndoorPm25: number
  achPerHour: number
  purifierAchPerHour: number
  safeThresholdUgM3: number
  minutesToSafeThreshold: number | null
  exceedsSafeAtSteadyState: boolean
  points: IndoorDecayPoint[]
}

/**
 * Solves the single-zone indoor PM2.5 mass-balance ODE analytically over 0–240 min:
 *   dC_in/dt = p * ach * C_out - (ach + dep + cadr/V) * C_in
 */
export function simulateIndoorPm25Decay({
  outdoorPm25_ug_m3,
  windowState,
  purifierMode,
  initialIndoorPm25,
  durationMin = 240,
  stepMin = 10,
}: IndoorDecayInput): IndoorDecayResult {
  const cleanOutdoor = sanitizeNonNegative(outdoorPm25_ug_m3)
  const isClearAirBaseline = cleanOutdoor == null
  const outdoorPm25Used = cleanOutdoor ?? CLEAR_AIR_BASELINE_PM25

  const { achPerHour, penetrationFactor } = WINDOW_PARAMS[windowState]
  const purifierAchPerHour = PURIFIER_CADR_M3_H[purifierMode] / ROOM_VOLUME_M3
  const totalLossRatePerHour =
    achPerHour + SURFACE_DEPOSITION_ACH + purifierAchPerHour
  const sourceRateUgM3PerHour =
    penetrationFactor * achPerHour * outdoorPm25Used

  const steadyStatePm25 = sourceRateUgM3PerHour / totalLossRatePerHour

  // Default starting indoor PM2.5 assumes recent ambient equilibrium before mitigation
  const c0 =
    sanitizeNonNegative(initialIndoorPm25) ?? outdoorPm25Used * 0.82

  const totalMin = Math.max(30, durationMin)
  const dt = Math.max(1, stepMin)
  const points: IndoorDecayPoint[] = []

  const evalConcentration = (minute: number): number => {
    const hours = minute / 60
    return (
      steadyStatePm25 +
      (c0 - steadyStatePm25) * Math.exp(-totalLossRatePerHour * hours)
    )
  }

  for (let m = 0; m <= totalMin; m += dt) {
    points.push({
      minute: m,
      indoorPm25: Number(evalConcentration(m).toFixed(2)),
    })
  }
  if (points[points.length - 1]?.minute !== totalMin) {
    points.push({
      minute: totalMin,
      indoorPm25: Number(evalConcentration(totalMin).toFixed(2)),
    })
  }

  const finalIndoorPm25 = points[points.length - 1].indoorPm25
  const threshold = SAFE_INDOOR_THRESHOLD_UG_M3
  const exceedsSafeAtSteadyState = steadyStatePm25 >= threshold

  let minutesToSafeThreshold: number | null = null
  if (c0 <= threshold) {
    minutesToSafeThreshold = steadyStatePm25 < threshold ? 0 : null
  } else if (steadyStatePm25 < threshold) {
    const ratio = (threshold - steadyStatePm25) / (c0 - steadyStatePm25)
    if (ratio > 0 && ratio < 1) {
      minutesToSafeThreshold = Number(
        ((-60 / totalLossRatePerHour) * Math.log(ratio)).toFixed(1),
      )
    }
  }

  return {
    outdoorPm25Used,
    isClearAirBaseline,
    windowState,
    purifierMode,
    initialIndoorPm25: Number(c0.toFixed(2)),
    steadyStatePm25: Number(steadyStatePm25.toFixed(2)),
    finalIndoorPm25,
    achPerHour,
    purifierAchPerHour: Number(purifierAchPerHour.toFixed(2)),
    safeThresholdUgM3: threshold,
    minutesToSafeThreshold,
    exceedsSafeAtSteadyState,
    points,
  }
}
