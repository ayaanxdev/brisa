import type { PinnedPlace } from '../types/air'

export const PINNED_PLACES_KEY = 'brisa.pinned_places.v1'
export const MAX_PINNED_PLACES = 4

export function loadPinnedPlaces(): PinnedPlace[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(PINNED_PLACES_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is PinnedPlace => {
        if (typeof item !== 'object' || item === null) return false
        const r = item as Record<string, unknown>
        return (
          typeof r.id === 'string' &&
          r.id.trim().length > 0 &&
          typeof r.label === 'string' &&
          r.label.trim().length > 0 &&
          typeof r.lat === 'number' &&
          Number.isFinite(r.lat) &&
          r.lat >= -90 &&
          r.lat <= 90 &&
          typeof r.lon === 'number' &&
          Number.isFinite(r.lon) &&
          r.lon >= -180 &&
          r.lon <= 180
        )
      })
      .map((item) => ({
        id: item.id,
        label: item.label.trim(),
        lat: item.lat,
        lon: item.lon,
      }))
      .slice(0, MAX_PINNED_PLACES)
  } catch {
    return []
  }
}

export function savePinnedPlaces(places: PinnedPlace[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PINNED_PLACES_KEY, JSON.stringify(places))
  } catch {
    // Storage quota or restricted mode
  }
}
