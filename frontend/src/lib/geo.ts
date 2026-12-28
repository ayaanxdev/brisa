const EARTH_RADIUS_KM = 6371.0

export function normalizeLon(lon: number): number {
  if (!Number.isFinite(lon)) return 0
  if (lon === 180) return 180
  return ((((lon + 180) % 360) + 360) % 360) - 180
}

export function coordsMatchWithin(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
  toleranceDeg = 1e-4,
): boolean {
  return (
    Math.abs(a.lat - b.lat) < toleranceDeg &&
    Math.abs(a.lon - b.lon) < toleranceDeg
  )
}

const toRad = (deg: number) => (deg * Math.PI) / 180
const toDeg = (rad: number) => (rad * 180) / Math.PI

export function haversineKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const p1 = toRad(lat1)
  const p2 = toRad(lat2)
  const dp = toRad(lat2 - lat1)
  const dl = toRad(lon2 - lon1)
  const a =
    Math.sin(dp / 2) ** 2 +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2
  const clamped = Math.min(1, Math.max(0, a))
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped))
}

/** Compass bearing in degrees (0=N, 90=E) from point 1 toward point 2. Mirrors backend fusion.py. */
export function bearingDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const p1 = toRad(lat1)
  const p2 = toRad(lat2)
  const dl = toRad(lon2 - lon1)
  const x = Math.sin(dl) * Math.cos(p2)
  const y =
    Math.cos(p1) * Math.sin(p2) -
    Math.sin(p1) * Math.cos(p2) * Math.cos(dl)
  return (toDeg(Math.atan2(x, y)) + 360) % 360
}

export function angularDiffDeg(a: number, b: number): number {
  return Math.abs(((a - b + 180) % 360 + 360) % 360 - 180)
}

/**
 * Station or hotspot lies upwind when the bearing FROM target TOWARD point
 * falls within ±halfAngleDeg (default 60°) of wind_from_deg.
 */
export function isWithinUpwindCone(
  targetLat: number,
  targetLon: number,
  pointLat: number,
  pointLon: number,
  windFromDeg: number | null | undefined,
  halfAngleDeg = 60,
): boolean {
  if (windFromDeg == null || !Number.isFinite(windFromDeg)) {
    return false
  }
  const bearing = bearingDeg(targetLat, targetLon, pointLat, pointLon)
  return angularDiffDeg(bearing, windFromDeg) <= halfAngleDeg
}

/** Returns [lon, lat] destination point given start, compass bearing (deg), and distance (km). */
export function destinationLonLat(
  lat: number,
  lon: number,
  compassDeg: number,
  distanceKm: number,
): [number, number] {
  const angularDist = distanceKm / EARTH_RADIUS_KM
  const brng = toRad(compassDeg)
  const lat1 = toRad(lat)
  const lon1 = toRad(lon)

  const sinLat2 =
    Math.sin(lat1) * Math.cos(angularDist) +
    Math.cos(lat1) * Math.sin(angularDist) * Math.cos(brng)
  const lat2 = Math.asin(Math.min(1, Math.max(-1, sinLat2)))
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(angularDist) * Math.cos(lat1),
      Math.cos(angularDist) - Math.sin(lat1) * Math.sin(lat2),
    )

  return [((toDeg(lon2) + 540) % 360) - 180, toDeg(lat2)]
}

/**
 * Projects a directional downwind smoke cone polygon from a NASA FIRMS hotspot
 * using wind direction (downwind = windFrom + 180°), wind speed (m/s), and FRP (MW).
 */
export function buildSmokeConeCoords(
  hotspotLat: number,
  hotspotLon: number,
  windFromDeg: number | null,
  windSpeedMs: number | null,
  frpMw: number | null,
): [number, number][] {
  const fromDeg = windFromDeg ?? 270
  const downwindDeg = (fromDeg + 180) % 360
  const speed = windSpeedMs != null && Number.isFinite(windSpeedMs) ? windSpeedMs : 2.8
  const frp = frpMw != null && Number.isFinite(frpMw) ? Math.max(1, frpMw) : 12

  const lengthKm = Math.min(34, Math.max(7, 4.5 + speed * 2.2 + Math.sqrt(frp) * 1.15))
  const halfSpreadDeg = Math.min(28, Math.max(11, 25 - speed * 1.1))

  const origin: [number, number] = [hotspotLon, hotspotLat]
  const coords: [number, number][] = [origin]

  const steps = 12
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const angle = downwindDeg - halfSpreadDeg + t * (halfSpreadDeg * 2)
    // Taper slightly at outer edges for an authentic plume fan
    const edgeTaper = 1 - 0.12 * Math.abs(t * 2 - 1)
    coords.push(destinationLonLat(hotspotLat, hotspotLon, angle, lengthKm * edgeTaper))
  }
  coords.push(origin)
  return coords
}

/** Builds a ±60° upwind sector polygon around the target coordinate. */
export function buildUpwindSectorCoords(
  targetLat: number,
  targetLon: number,
  windFromDeg: number,
  radiusKm = 18,
  halfAngleDeg = 60,
): [number, number][] {
  const origin: [number, number] = [targetLon, targetLat]
  const coords: [number, number][] = [origin]
  const steps = 20
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    const angle = windFromDeg - halfAngleDeg + t * (halfAngleDeg * 2)
    coords.push(destinationLonLat(targetLat, targetLon, angle, radiusKm))
  }
  coords.push(origin)
  return coords
}

export function compassLabel(deg: number | null | undefined): string {
  if (deg == null || !Number.isFinite(deg)) return '--'
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW']
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16]
}

export function formatHotspotAttributionBrief(params: {
  targetLat: number
  targetLon: number
  distanceKm: number
  bearingDeg: number
  intersectsUpwind: boolean
  windSpeedMs: number | null
  windFromDeg: number | null
  frpMw: number | null
  satellite: string | null
  acqDate: string | null
  acqTime: string | null
}): string {
  const bearingCompass = compassLabel(params.bearingDeg)
  const windCompass = compassLabel(params.windFromDeg)
  const sat = params.satellite || 'VIIRS'
  const acq = [params.acqDate, params.acqTime ? `${params.acqTime} UTC` : null]
    .filter(Boolean)
    .join(' ')
  const headerMeta = acq ? `${sat}, ${acq}` : sat
  const windText =
    params.windSpeedMs != null && params.windFromDeg != null
      ? `${params.windSpeedMs.toFixed(1)} m/s from ${windCompass} (${Math.round(params.windFromDeg)}°)`
      : params.windSpeedMs != null
        ? `${params.windSpeedMs.toFixed(1)} m/s (direction unavailable)`
        : 'unavailable'
  const frpText = params.frpMw != null ? `${params.frpMw.toFixed(1)} MW` : 'unreported'
  const sectorText =
    params.windFromDeg == null
      ? 'UNDETERMINED (wind direction unavailable)'
      : params.intersectsUpwind
        ? 'INTERSECTS ±60° upwind sector — smoke plume transport toward target is plausible'
        : 'OUTSIDE ±60° upwind sector — crosswind/downwind relative to target'
  const guidance =
    params.windFromDeg == null
      ? 'Citizens/schools/logistics: wind direction is unavailable, so upwind plume transport cannot be confirmed. Monitor local visibility and refresh telemetry for updated wind vectors.'
      : params.intersectsUpwind
        ? 'Citizens/schools: move outdoor recess/exercise indoors and close windward windows. Logistics: anticipate reduced roadside visibility and shift outdoor staging downwind-clear.'
        : 'Citizens/schools/logistics: plume is outside the active ±60° upwind corridor; continue monitoring if wind direction shifts.'

  return [
    `Brisa Upwind Attribution Brief | NASA FIRMS (${headerMeta})`,
    `Target: ${params.targetLat.toFixed(4)}, ${params.targetLon.toFixed(4)} | Hotspot: ${params.distanceKm.toFixed(1)} km at ${Math.round(params.bearingDeg)}° ${bearingCompass}`,
    `Sector Check: ${sectorText}`,
    `Live Wind: ${windText} | FRP: ${frpText}`,
    `Action Summary: ${guidance}`,
  ].join('\n')
}
