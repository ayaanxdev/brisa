import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bookmark,
  Check,
  Compass,
  Copy,
  Flame,
  MapPin,
  Plus,
  Wind,
  X,
} from 'lucide-react'
import maplibregl, {
  type GeoJSONSource,
  type Map as MapLibreMap,
  type Marker,
  type StyleSpecification,
} from 'maplibre-gl'
import { BRAND } from '../config/brand'
import type { CurrentAirResponse, HotspotItem } from '../types/air'
import {
  buildSmokeConeCoords,
  buildUpwindSectorCoords,
  compassLabel,
  formatHotspotAttributionBrief,
  isWithinUpwindCone,
} from '../lib/geo'

const OPENFREEMAP_DARK_STYLE = 'https://tiles.openfreemap.org/styles/dark'

// Crisp 12px inline SVGs matching Lucide 2px stroke geometry (zero emoji/glyphs)
const ICON_WIND =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 text-sky-300"><path d="M12.8 19.6A2 2 0 1 0 14 16H2"/><path d="M17.5 8a2.5 2.5 0 1 1 2 4H2"/><path d="M9.8 4.4A2 2 0 1 1 11 8H2"/></svg>'
const ICON_BAN =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 text-rose-400"><circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/></svg>'
const ICON_FLAME =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>'

function buildFallbackDarkStyle(): StyleSpecification {
  const graticuleFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = []
  for (let lon = 68; lon <= 98; lon += 1) {
    graticuleFeatures.push({
      type: 'Feature',
      properties: { kind: lon % 5 === 0 ? 'major' : 'minor' },
      geometry: {
        type: 'LineString',
        coordinates: [
          [lon, 6],
          [lon, 38],
        ],
      },
    })
  }
  for (let lat = 6; lat <= 38; lat += 1) {
    graticuleFeatures.push({
      type: 'Feature',
      properties: { kind: lat % 5 === 0 ? 'major' : 'minor' },
      geometry: {
        type: 'LineString',
        coordinates: [
          [68, lat],
          [98, lat],
        ],
      },
    })
  }

  return {
    version: 8,
    name: `${BRAND.name} Fallback Dark Spatial Grid`,
    sources: {
      graticule: {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: graticuleFeatures,
        },
      },
    },
    layers: [
      {
        id: 'bg',
        type: 'background',
        paint: {
          'background-color': '#060a12',
        },
      },
      {
        id: 'graticule-minor',
        type: 'line',
        source: 'graticule',
        filter: ['==', ['get', 'kind'], 'minor'],
        paint: {
          'line-color': 'rgba(148, 163, 184, 0.08)',
          'line-width': 1,
        },
      },
      {
        id: 'graticule-major',
        type: 'line',
        source: 'graticule',
        filter: ['==', ['get', 'kind'], 'major'],
        paint: {
          'line-color': 'rgba(148, 163, 184, 0.16)',
          'line-width': 1.2,
        },
      },
    ],
  }
}

interface PinnedPlace {
  id: string
  label: string
  lat: number
  lon: number
}

const PINNED_PLACES_KEY = 'brisa.pinned_places.v1'
const MAX_PINNED_PLACES = 4
const QUICK_PIN_LABELS = ['Home', 'Work', 'Campus', 'Park'] as const

function loadPinnedPlaces(): PinnedPlace[] {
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
          r.id.length > 0 &&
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
      .slice(0, MAX_PINNED_PLACES)
  } catch {
    return []
  }
}

function savePinnedPlaces(places: PinnedPlace[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(PINNED_PLACES_KEY, JSON.stringify(places))
  } catch {
    // Storage quota or restricted mode
  }
}

interface BrisaMapProps {
  target: { lat: number; lon: number; zoom?: number }
  air: CurrentAirResponse | null
  hotspots: HotspotItem[]
  drawerOpen: boolean
  panelCollapsed: boolean
  onSelectCoord: (lat: number, lon: number) => void
  onRefreshTarget?: () => void
  onMapStyleStatus: (status: 'openfreemap' | 'fallback') => void
}

const EMPTY_FC: GeoJSON.FeatureCollection = {
  type: 'FeatureCollection',
  features: [],
}

function isSameHotspot(a: HotspotItem, b: HotspotItem): boolean {
  return (
    Math.abs(a.latitude - b.latitude) < 1e-4 &&
    Math.abs(a.longitude - b.longitude) < 1e-4 &&
    (a.acq_date ?? '') === (b.acq_date ?? '') &&
    (a.acq_time ?? '') === (b.acq_time ?? '')
  )
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function formatSafeNumber(value: unknown, decimals = 1): string {
  const num = Number(value)
  return Number.isFinite(num) ? num.toFixed(decimals) : '--'
}

function computeCameraPadding(drawerOpen: boolean, panelCollapsed: boolean) {
  const wide = typeof window !== 'undefined' ? window.innerWidth >= 1024 : true
  if (!wide) {
    return { top: 80, bottom: 32, left: 20, right: 20 }
  }
  return {
    top: 84,
    bottom: 56,
    left: panelCollapsed ? 24 : 416,
    right: drawerOpen ? 464 : 24,
  }
}

export function BrisaMap({
  target,
  air,
  hotspots,
  drawerOpen,
  panelCollapsed,
  onSelectCoord,
  onRefreshTarget,
  onMapStyleStatus,
}: BrisaMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const markersRef = useRef<Marker[]>([])
  const styleReadyRef = useRef(false)
  const usedFallbackRef = useRef(false)
  const onSelectCoordRef = useRef(onSelectCoord)
  onSelectCoordRef.current = onSelectCoord
  const onStyleStatusRef = useRef(onMapStyleStatus)
  onStyleStatusRef.current = onMapStyleStatus

  const [selectedHotspot, setSelectedHotspot] = useState<HotspotItem | null>(
    null,
  )
  const [hotspotScreenPos, setHotspotScreenPos] = useState<{
    x: number
    y: number
  } | null>(null)
  const [copiedBrief, setCopiedBrief] = useState(false)

  const [pinnedPlaces, setPinnedPlaces] = useState<PinnedPlace[]>(() =>
    loadPinnedPlaces(),
  )
  const [pinFormOpen, setPinFormOpen] = useState(false)
  const [pinLabelInput, setPinLabelInput] = useState('')
  const pinInputRef = useRef<HTMLInputElement | null>(null)

  // Initialize MapLibre once
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const map = new maplibregl.Map({
      container: el,
      style: OPENFREEMAP_DARK_STYLE,
      center: [target.lon, target.lat],
      zoom: target.zoom ?? 11.2,
      attributionControl: { compact: true },
      pitchWithRotate: false,
    })

    map.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      'bottom-right',
    )

    mapRef.current = map

    const ensureOverlayLayers = () => {
      if (!map.getSource('upwind-sector')) {
        map.addSource('upwind-sector', { type: 'geojson', data: EMPTY_FC })
        map.addLayer({
          id: 'upwind-sector-fill',
          type: 'fill',
          source: 'upwind-sector',
          paint: {
            'fill-color': '#38bdf8',
            'fill-opacity': 0.085,
          },
        })
        map.addLayer({
          id: 'upwind-sector-outline',
          type: 'line',
          source: 'upwind-sector',
          paint: {
            'line-color': 'rgba(56, 189, 248, 0.38)',
            'line-width': 1.25,
            'line-dasharray': [4, 4],
          },
        })
      }

      if (!map.getSource('smoke-cones')) {
        map.addSource('smoke-cones', { type: 'geojson', data: EMPTY_FC })
        map.addLayer({
          id: 'smoke-cones-fill',
          type: 'fill',
          source: 'smoke-cones',
          paint: {
            'fill-color': [
              'case',
              ['boolean', ['get', 'is_upwind'], false],
              '#fb7185',
              '#f59e0b',
            ],
            'fill-opacity': ['coalesce', ['get', 'opacity'], 0.24],
          },
        })
        map.addLayer({
          id: 'smoke-cones-outline',
          type: 'line',
          source: 'smoke-cones',
          paint: {
            'line-color': [
              'case',
              ['boolean', ['get', 'is_upwind'], false],
              'rgba(251, 113, 133, 0.65)',
              'rgba(245, 158, 11, 0.5)',
            ],
            'line-width': 1.2,
          },
        })
      }

      if (!map.getSource('excluded-lines')) {
        map.addSource('excluded-lines', { type: 'geojson', data: EMPTY_FC })
        map.addLayer({
          id: 'excluded-lines-layer',
          type: 'line',
          source: 'excluded-lines',
          paint: {
            'line-color': 'rgba(244, 63, 94, 0.48)',
            'line-width': 1.35,
            'line-dasharray': [2, 4],
          },
        })
      }

      if (!map.getSource('station-lines')) {
        map.addSource('station-lines', { type: 'geojson', data: EMPTY_FC })
        map.addLayer({
          id: 'station-lines-glow',
          type: 'line',
          source: 'station-lines',
          paint: {
            'line-color': [
              'case',
              ['boolean', ['get', 'is_upwind'], false],
              'rgba(56, 189, 248, 0.36)',
              'rgba(148, 163, 184, 0.22)',
            ],
            'line-width': ['+', ['coalesce', ['get', 'line_width'], 2], 3],
            'line-blur': 3,
          },
        })
        map.addLayer({
          id: 'station-lines-core',
          type: 'line',
          source: 'station-lines',
          paint: {
            'line-color': [
              'case',
              ['boolean', ['get', 'is_upwind'], false],
              '#38bdf8',
              '#cbd5e1',
            ],
            'line-width': ['coalesce', ['get', 'line_width'], 2],
            'line-opacity': ['coalesce', ['get', 'line_opacity'], 0.82],
          },
        })
      }
    }

    const switchToFallback = () => {
      if (usedFallbackRef.current) return
      usedFallbackRef.current = true
      styleReadyRef.current = false
      onStyleStatusRef.current('fallback')
      map.setStyle(buildFallbackDarkStyle())
    }

    const styleTimeout = window.setTimeout(() => {
      if (!styleReadyRef.current && !usedFallbackRef.current) {
        switchToFallback()
      }
    }, 4500)

    map.on('style.load', () => {
      window.clearTimeout(styleTimeout)
      styleReadyRef.current = true
      if (!usedFallbackRef.current) {
        onStyleStatusRef.current('openfreemap')
      }
      ensureOverlayLayers()
    })

    map.on('error', (evt) => {
      const msg = String(evt.error?.message ?? '')
      if (
        !styleReadyRef.current &&
        !usedFallbackRef.current &&
        (msg.includes('Failed to fetch') ||
          msg.includes('NetworkError') ||
          msg.includes('404') ||
          msg.includes('403') ||
          msg.includes('CORS'))
      ) {
        switchToFallback()
      }
    })

    map.on('click', (evt) => {
      const targetEl = evt.originalEvent.target as HTMLElement | null
      if (
        targetEl?.closest('.maplibregl-marker') ||
        targetEl?.closest('.maplibregl-popup')
      ) {
        return
      }
      setSelectedHotspot(null)
      onSelectCoordRef.current(evt.lngLat.lat, evt.lngLat.lng)
    })

    return () => {
      window.clearTimeout(styleTimeout)
      for (const m of markersRef.current) m.remove()
      markersRef.current = []
      map.remove()
      mapRef.current = null
      styleReadyRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Frame target cleanly inside the open map canvas (respecting left/right glass panels)
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    map.flyTo({
      center: [target.lon, target.lat],
      zoom: target.zoom ?? Math.max(map.getZoom(), 10.6),
      padding: computeCameraPadding(drawerOpen, panelCollapsed),
      duration: 850,
      essential: true,
    })
  }, [target.lat, target.lon, target.zoom, drawerOpen, panelCollapsed])

  // Sync GeoJSON math layers + crisp HTML markers
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    const syncOverlays = () => {
      const airMatchesTarget =
        air != null &&
        Math.abs(air.coordinates.lat - target.lat) < 1e-4 &&
        Math.abs(air.coordinates.lon - target.lon) < 1e-4
      const activeAir = airMatchesTarget ? air : null
      const activeHotspots = airMatchesTarget ? hotspots : []
      const windFrom = activeAir?.wind.from_deg ?? null
      const windSpeed = activeAir?.wind.speed_ms ?? null

      // 1. Upwind ±60° sector
      const sectorSource = map.getSource('upwind-sector') as GeoJSONSource | undefined
      if (sectorSource) {
        if (activeAir && windFrom != null && Number.isFinite(windFrom)) {
          sectorSource.setData({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'Polygon',
                  coordinates: [
                    buildUpwindSectorCoords(target.lat, target.lon, windFrom, 18, 60),
                  ],
                },
              },
            ],
          })
        } else {
          sectorSource.setData(EMPTY_FC)
        }
      }

      // 2. Downwind smoke cones from NASA FIRMS hotspots
      const conesSource = map.getSource('smoke-cones') as GeoJSONSource | undefined
      if (conesSource) {
        const coneFeatures: GeoJSON.Feature<GeoJSON.Polygon>[] = activeHotspots.map(
          (h) => {
            const upwind = isWithinUpwindCone(
              target.lat,
              target.lon,
              h.latitude,
              h.longitude,
              windFrom,
              60,
            )
            const frp = h.frp ?? 10
            const opacity = Math.min(0.42, Math.max(0.16, 0.14 + frp / 140))
            return {
              type: 'Feature',
              properties: {
                is_upwind: upwind,
                opacity,
              },
              geometry: {
                type: 'Polygon',
                coordinates: [
                  buildSmokeConeCoords(
                    h.latitude,
                    h.longitude,
                    windFrom,
                    windSpeed,
                    h.frp,
                  ),
                ],
              },
            }
          },
        )
        conesSource.setData({
          type: 'FeatureCollection',
          features: coneFeatures,
        })
      }

      // 3. Station provenance lines (used + excluded/spike)
      const stationSource = map.getSource('station-lines') as GeoJSONSource | undefined
      if (stationSource) {
        const usedFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = (
          activeAir?.provenance.used_stations ?? []
        )
          .filter(
            (s): s is typeof s & { lat: number; lon: number } =>
              s.lat != null && s.lon != null,
          )
          .map((s) => {
            const upwind = isWithinUpwindCone(
              target.lat,
              target.lon,
              s.lat,
              s.lon,
              windFrom,
              60,
            )
            const lineWidth = 1.5 + Math.min(4.0, s.weight_share * 9)
            const lineOpacity = 0.5 + Math.min(0.45, s.weight_share * 1.1)
            return {
              type: 'Feature',
              properties: {
                is_upwind: upwind,
                line_width: lineWidth,
                line_opacity: lineOpacity,
              },
              geometry: {
                type: 'LineString',
                coordinates: [
                  [s.lon, s.lat],
                  [target.lon, target.lat],
                ],
              },
            }
          })
        stationSource.setData({
          type: 'FeatureCollection',
          features: usedFeatures,
        })
      }

      const excludedSource = map.getSource('excluded-lines') as GeoJSONSource | undefined
      if (excludedSource) {
        const excludedFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [
          ...(activeAir?.provenance.excluded_stations ?? []),
          ...(activeAir?.provenance.spike_rejections ?? []),
        ]
          .filter(
            (s): s is typeof s & { lat: number; lon: number } =>
              s.lat != null && s.lon != null,
          )
          .map((s) => ({
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'LineString',
              coordinates: [
                [s.lon, s.lat],
                [target.lon, target.lat],
              ],
            },
          }))
        excludedSource.setData({
          type: 'FeatureCollection',
          features: excludedFeatures,
        })
      }

      // 4. Rebuild interactive HTML markers
      for (const m of markersRef.current) m.remove()
      markersRef.current = []

      // Target reticle marker (kept independent of loaded response coordinates)
      const targetEl = document.createElement('div')
      targetEl.className = 'relative pointer-events-none'
      targetEl.innerHTML = `
        <div class="target-pulse absolute left-0 top-0 h-10 w-10 rounded-full border border-sky-400/75 bg-sky-400/15"></div>
        <div class="absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 h-4 w-4 rounded-full border-2 border-white bg-sky-400 shadow-[0_0_20px_rgba(56,189,248,0.9)]"></div>
      `
      markersRef.current.push(
        new maplibregl.Marker({ element: targetEl, anchor: 'center' })
          .setLngLat([target.lon, target.lat])
          .addTo(map),
      )

      // Used stations markers with weight %, distance, and ±60° UPWIND badge
      for (const s of activeAir?.provenance.used_stations ?? []) {
        if (s.lat == null || s.lon == null) continue
        const upwind = isWithinUpwindCone(
          target.lat,
          target.lon,
          s.lat,
          s.lon,
          windFrom,
          60,
        )
        const el = document.createElement('div')
        el.className = 'cursor-pointer select-none'
        const sharePct = Math.round(s.weight_share * 100)
        el.innerHTML = `
          <div class="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium tabular-nums backdrop-blur-md shadow-[0_6px_20px_rgba(0,0,0,0.55)] transition-transform duration-150 hover:scale-105 ${
            upwind
              ? 'bg-sky-950/90 border border-sky-400/65 text-sky-100'
              : 'bg-slate-950/88 border border-white/20 text-slate-100'
          }">
            ${
              upwind
                ? ICON_WIND
                : '<span class="h-2 w-2 rounded-full bg-teal-400"></span>'
            }
            <span class="font-semibold">${s.pm25_ug_m3.toFixed(1)}</span>
            <span class="${upwind ? 'text-sky-200/80' : 'text-slate-300'}">${sharePct}% · ${s.distance_km.toFixed(1)}km</span>
            ${
              upwind
                ? '<span class="ml-0.5 rounded-full bg-sky-400/20 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-sky-200 border border-sky-400/45">UPWIND</span>'
                : ''
            }
          </div>
        `
        const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(`
          <div class="text-xs space-y-1 tabular-nums">
            <div class="font-semibold text-white">${escapeHtml(String(s.station_name ?? ''))}</div>
            <div class="text-slate-200">PM2.5: <span class="font-semibold text-sky-300">${formatSafeNumber(s.pm25_ug_m3, 1)} µg/m³</span></div>
            <div class="text-slate-300">Weight share: ${formatSafeNumber(Number(s.weight_share) * 100, 1)}% · ${formatSafeNumber(s.distance_km, 1)} km · ${formatSafeNumber(s.age_hours, 1)}h old</div>
            ${upwind ? '<div class="text-sky-300 font-medium">Within ±60° upwind corridor (wind-boosted)</div>' : ''}
          </div>
        `)
        markersRef.current.push(
          new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([s.lon, s.lat])
            .setPopup(popup)
            .addTo(map),
        )
      }

      // Excluded (stale > 6h) & Spike-rejected stations with crossed-out styling
      const rejectedItems = [
        ...(activeAir?.provenance.spike_rejections ?? []).map((s) => ({
          ...s,
          kind: 'spike' as const,
        })),
        ...(activeAir?.provenance.excluded_stations ?? []).map((s) => ({
          ...s,
          kind: 'stale' as const,
        })),
      ]
      for (const s of rejectedItems) {
        if (s.lat == null || s.lon == null) continue
        const el = document.createElement('div')
        el.className = 'cursor-pointer select-none'
        const valText =
          s.pm25_ug_m3 != null
            ? `${s.pm25_ug_m3.toFixed(0)} µg/m³`
            : s.age_hours != null
              ? `${s.age_hours.toFixed(1)}h`
              : 'Excluded'
        el.innerHTML = `
          <div class="flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] tabular-nums bg-rose-950/88 border border-rose-400/50 text-rose-100 backdrop-blur-md shadow-[0_6px_20px_rgba(0,0,0,0.55)]">
            ${ICON_BAN}
            <span class="line-through decoration-rose-400 decoration-2 text-rose-200/90">${escapeHtml(valText)}</span>
            <span class="text-[9px] uppercase tracking-wider text-rose-200 font-semibold">${s.kind === 'spike' ? 'SPIKE' : 'STALE'}</span>
          </div>
        `
        const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(`
          <div class="text-xs space-y-1 tabular-nums">
            <div class="font-semibold text-rose-200 line-through">${escapeHtml(String(s.station_name ?? ''))}</div>
            <div class="text-rose-200">${s.kind === 'spike' ? 'Rejected: >3x median & +25 µg/m³' : 'Excluded: >6h stale or invalid'}</div>
            <div class="text-slate-300">Distance: ${formatSafeNumber(s.distance_km, 1)} km</div>
          </div>
        `)
        markersRef.current.push(
          new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([s.lon, s.lat])
            .setPopup(popup)
            .addTo(map),
        )
      }

      // NASA FIRMS hotspots markers (click opens React dark-glass Attribution Brief popover)
      for (const h of activeHotspots) {
        const upwind = isWithinUpwindCone(
          target.lat,
          target.lon,
          h.latitude,
          h.longitude,
          windFrom,
          60,
        )
        const el = document.createElement('button')
        el.type = 'button'
        el.className = 'cursor-pointer select-none focus:outline-none'
        el.setAttribute(
          'aria-label',
          `Inspect NASA FIRMS hotspot at ${h.distance_km.toFixed(1)} km, ${Math.round(h.bearing_from_target_deg)} degrees`,
        )
        el.innerHTML = `
          <div class="flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums backdrop-blur-md shadow-[0_6px_18px_rgba(0,0,0,0.55)] transition-transform duration-150 hover:scale-105 ${
            upwind
              ? 'bg-rose-950/90 border border-rose-400/70 text-rose-100'
              : 'bg-amber-950/90 border border-amber-400/60 text-amber-100'
          }">
            <span class="${upwind ? 'text-rose-300' : 'text-amber-300'}">${ICON_FLAME}</span>
            <span>${h.frp != null ? `${h.frp.toFixed(0)} MW` : 'FIRMS'}</span>
          </div>
        `
        el.addEventListener('click', (evt) => {
          evt.stopPropagation()
          setCopiedBrief(false)
          setSelectedHotspot(h)
        })
        markersRef.current.push(
          new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([h.longitude, h.latitude])
            .addTo(map),
        )
      }
    }

    if (styleReadyRef.current) {
      syncOverlays()
    } else {
      const onceLoaded = () => syncOverlays()
      map.once('style.load', onceLoaded)
      return () => {
        map.off('style.load', onceLoaded)
      }
    }
  }, [air, hotspots, target.lat, target.lon])

  // Dismiss hotspot popover when queried target changes
  useEffect(() => {
    setSelectedHotspot(null)
    setCopiedBrief(false)
  }, [target.lat, target.lon])

  // Reconcile selected hotspot whenever fresh hotspot data arrives
  useEffect(() => {
    if (!selectedHotspot) return
    const matched = hotspots.find((h) => isSameHotspot(selectedHotspot, h))
    if (matched) {
      if (matched !== selectedHotspot) {
        setSelectedHotspot(matched)
      }
    } else {
      setSelectedHotspot(null)
      setCopiedBrief(false)
    }
  }, [hotspots, selectedHotspot])

  // Track selected hotspot projected position across map pan/zoom
  useEffect(() => {
    const map = mapRef.current
    if (!map || !selectedHotspot) {
      setHotspotScreenPos(null)
      return
    }
    const updatePosition = () => {
      const pt = map.project([selectedHotspot.longitude, selectedHotspot.latitude])
      setHotspotScreenPos({ x: pt.x, y: pt.y })
    }
    updatePosition()
    map.on('move', updatePosition)
    map.on('resize', updatePosition)
    return () => {
      map.off('move', updatePosition)
      map.off('resize', updatePosition)
    }
  }, [selectedHotspot])

  // Close hotspot popover or pin composer on Escape
  useEffect(() => {
    if (!selectedHotspot && !pinFormOpen) return
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        if (pinFormOpen) setPinFormOpen(false)
        else setSelectedHotspot(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedHotspot, pinFormOpen])

  useEffect(() => {
    if (pinFormOpen) {
      pinInputRef.current?.focus()
    }
  }, [pinFormOpen])

  const windFromDeg = air?.wind.from_deg ?? null
  const windSpeedMs = air?.wind.speed_ms ?? null

  const selectedHotspotUpwind = useMemo(() => {
    if (!selectedHotspot) return false
    return isWithinUpwindCone(
      target.lat,
      target.lon,
      selectedHotspot.latitude,
      selectedHotspot.longitude,
      windFromDeg,
      60,
    )
  }, [selectedHotspot, target.lat, target.lon, windFromDeg])

  const handleCopyAttributionBrief = async () => {
    if (!selectedHotspot) return
    const brief = formatHotspotAttributionBrief({
      targetLat: target.lat,
      targetLon: target.lon,
      distanceKm: selectedHotspot.distance_km,
      bearingDeg: selectedHotspot.bearing_from_target_deg,
      intersectsUpwind: selectedHotspotUpwind,
      windSpeedMs,
      windFromDeg,
      frpMw: selectedHotspot.frp,
      satellite: selectedHotspot.satellite,
      acqDate: selectedHotspot.acq_date,
      acqTime: selectedHotspot.acq_time,
    })
    try {
      await navigator.clipboard.writeText(brief)
      setCopiedBrief(true)
      window.setTimeout(() => setCopiedBrief(false), 1800)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  const isTargetPinned = useMemo(
    () =>
      pinnedPlaces.some(
        (p) =>
          Math.abs(p.lat - target.lat) < 0.002 &&
          Math.abs(p.lon - target.lon) < 0.002,
      ),
    [pinnedPlaces, target.lat, target.lon],
  )

  const handleSavePin = (rawLabel?: string) => {
    const label = (rawLabel ?? pinLabelInput).trim().slice(0, 18)
    if (!label || pinnedPlaces.length >= MAX_PINNED_PLACES || isTargetPinned) {
      return
    }
    const next: PinnedPlace[] = [
      ...pinnedPlaces,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        label,
        lat: Number(target.lat.toFixed(4)),
        lon: Number(target.lon.toFixed(4)),
      },
    ]
    setPinnedPlaces(next)
    savePinnedPlaces(next)
    setPinLabelInput('')
    setPinFormOpen(false)
  }

  const handleUnpin = (id: string) => {
    const next = pinnedPlaces.filter((p) => p.id !== id)
    setPinnedPlaces(next)
    savePinnedPlaces(next)
  }

  const handleJumpPinned = (place: PinnedPlace) => {
    const sameSpot =
      Math.abs(place.lat - target.lat) < 1e-4 &&
      Math.abs(place.lon - target.lon) < 1e-4
    onSelectCoord(place.lat, place.lon)
    if (sameSpot) {
      onRefreshTarget?.()
    }
  }

  const clampedPopoverStyle = useMemo(() => {
    if (!hotspotScreenPos || typeof window === 'undefined') return undefined
    const cardW = 304
    const cardH = 236
    const left = Math.min(
      Math.max(16, hotspotScreenPos.x - cardW / 2),
      Math.max(16, window.innerWidth - cardW - 16),
    )
    const preferAbove = hotspotScreenPos.y - cardH - 22
    const top =
      preferAbove >= 76
        ? preferAbove
        : Math.min(
            hotspotScreenPos.y + 22,
            Math.max(76, window.innerHeight - cardH - 20),
          )
    return { left: `${left}px`, top: `${top}px` }
  }, [hotspotScreenPos])

  const desktopLeftInset = panelCollapsed ? 'lg:left-6' : 'lg:left-[420px]'
  const desktopRightInset = drawerOpen ? 'lg:right-[468px]' : 'lg:right-16'

  return (
    <>
      <div
        ref={containerRef}
        className="fixed inset-0 h-full w-full bg-[#060a12]"
        aria-label={`${BRAND.name} interactive air quality map`}
      />

      {/* Upwind Attribution Brief Popover on FIRMS Hotspot Click */}
      {selectedHotspot && clampedPopoverStyle && (
        <div
          role="dialog"
          aria-label="FIRMS hotspot upwind attribution brief"
          style={clampedPopoverStyle}
          className="glass-panel pointer-events-auto fixed z-20 w-[304px] rounded-2xl p-3.5 text-slate-100"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-200">
                <Flame aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">NASA FIRMS Hotspot</span>
              </div>
              <div className="mt-0.5 tabular-nums text-[11px] text-slate-300">
                {selectedHotspot.satellite ?? 'VIIRS'}
                {selectedHotspot.acq_date
                  ? ` · ${selectedHotspot.acq_date}`
                  : ''}
                {selectedHotspot.acq_time
                  ? ` ${selectedHotspot.acq_time} UTC`
                  : ''}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedHotspot(null)}
              className="brisa-icon-btn h-7 w-7 shrink-0"
              aria-label="Close hotspot attribution popover"
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-2 border-y border-white/[0.08] py-2.5 text-xs tabular-nums">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Distance
              </div>
              <div className="mt-0.5 font-semibold text-white">
                {selectedHotspot.distance_km.toFixed(1)} km
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Bearing
              </div>
              <div className="mt-0.5 inline-flex items-center gap-1 font-semibold text-white">
                <Compass
                  aria-hidden="true"
                  className="h-3 w-3 text-sky-300"
                />
                {Math.round(selectedHotspot.bearing_from_target_deg)}°{' '}
                {compassLabel(selectedHotspot.bearing_from_target_deg)}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Live Wind
              </div>
              <div className="mt-0.5 inline-flex items-center gap-1 text-slate-200">
                <Wind aria-hidden="true" className="h-3 w-3 text-sky-400" />
                {windSpeedMs != null ? `${windSpeedMs.toFixed(1)} m/s` : '--'}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-slate-400">
                Radiative Power
              </div>
              <div className="mt-0.5 text-slate-200">
                {selectedHotspot.frp != null
                  ? `${selectedHotspot.frp.toFixed(1)} MW`
                  : '-- MW'}
              </div>
            </div>
          </div>

          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${
                windFromDeg == null
                  ? 'border-white/[0.12] bg-white/[0.05] text-slate-300'
                  : selectedHotspotUpwind
                    ? 'border-rose-400/45 bg-rose-500/16 text-rose-200'
                    : 'border-white/[0.12] bg-white/[0.05] text-slate-300'
              }`}
            >
              {windFromDeg == null
                ? 'Wind direction unavailable'
                : selectedHotspotUpwind
                  ? 'Intersects ±60° upwind sector'
                  : 'Outside ±60° upwind sector'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => void handleCopyAttributionBrief()}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-full border border-sky-400/40 bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-100 transition-colors hover:bg-sky-500/30"
          >
            {copiedBrief ? (
              <>
                <Check
                  aria-hidden="true"
                  className="h-3.5 w-3.5 text-emerald-300"
                />
                <span>Copied Attribution Brief</span>
              </>
            ) : (
              <>
                <Copy aria-hidden="true" className="h-3.5 w-3.5" />
                <span>Copy Attribution Brief</span>
              </>
            )}
          </button>
        </div>
      )}

      {/* Zero-Login Pinned Places Bar (localStorage, max 4) */}
      <div
        className={`pointer-events-none fixed bottom-4 inset-x-4 z-10 flex flex-col items-center gap-2 ${desktopLeftInset} ${desktopRightInset}`}
      >
        {pinFormOpen && (
          <form
            onSubmit={(evt) => {
              evt.preventDefault()
              handleSavePin()
            }}
            className="glass-pill pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-2xl px-3 py-2 text-xs text-slate-100"
          >
            <input
              ref={pinInputRef}
              type="text"
              maxLength={18}
              value={pinLabelInput}
              onChange={(evt) => setPinLabelInput(evt.target.value)}
              placeholder="Label (e.g. Home)"
              aria-label="Pinned place label"
              className="w-32 rounded-full border border-white/[0.14] bg-slate-950/80 px-2.5 py-1 text-xs text-white placeholder:text-slate-400 focus:border-sky-400/60 focus:outline-none"
            />
            <div className="flex items-center gap-1">
              {QUICK_PIN_LABELS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleSavePin(preset)}
                  className="rounded-full border border-white/[0.1] bg-white/[0.05] px-2 py-0.5 text-[11px] text-slate-200 transition-colors hover:bg-white/[0.14] hover:text-white"
                >
                  {preset}
                </button>
              ))}
            </div>
            <button
              type="submit"
              disabled={!pinLabelInput.trim()}
              className="rounded-full border border-sky-400/45 bg-sky-500/25 px-2.5 py-1 text-[11px] font-medium text-sky-100 transition-colors hover:bg-sky-500/35 disabled:opacity-40"
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setPinFormOpen(false)}
              className="brisa-icon-btn h-6 w-6"
              aria-label="Cancel pinning location"
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
          </form>
        )}

        <nav
          aria-label="Pinned places"
          className="glass-pill pointer-events-auto flex max-w-full flex-wrap items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-slate-100"
        >
          <span className="inline-flex items-center gap-1 pr-1 text-[10px] font-semibold uppercase tracking-[0.11em] text-slate-300">
            <Bookmark aria-hidden="true" className="h-3 w-3 text-sky-400" />
            <span className="hidden sm:inline">Pinned</span>
          </span>

          {pinnedPlaces.map((place) => {
            const active =
              Math.abs(place.lat - target.lat) < 0.002 &&
              Math.abs(place.lon - target.lon) < 0.002
            return (
              <div
                key={place.id}
                className={`inline-flex items-center rounded-full border transition-colors ${
                  active
                    ? 'border-sky-400/50 bg-sky-500/22 text-sky-100'
                    : 'border-white/[0.12] bg-white/[0.04] text-slate-200'
                }`}
              >
                <button
                  type="button"
                  onClick={() => handleJumpPinned(place)}
                  aria-pressed={active}
                  aria-label={`Jump to pinned place ${place.label} (${place.lat.toFixed(4)}, ${place.lon.toFixed(4)})`}
                  className="inline-flex items-center gap-1 rounded-l-full py-0.5 pl-2.5 pr-1.5 text-[11px] font-medium hover:text-white"
                >
                  <MapPin aria-hidden="true" className="h-3 w-3 text-sky-300" />
                  <span>{place.label}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleUnpin(place.id)}
                  aria-label={`Unpin ${place.label}`}
                  title={`Unpin ${place.label}`}
                  className="inline-flex h-5 w-5 items-center justify-center rounded-r-full pr-0.5 text-slate-400 transition-colors hover:text-rose-300"
                >
                  <X aria-hidden="true" className="h-3 w-3" />
                </button>
              </div>
            )
          })}

          {pinnedPlaces.length === 0 && !pinFormOpen && (
            <span className="px-1 text-[11px] text-slate-400">
              No places pinned
            </span>
          )}

          <button
            type="button"
            disabled={
              pinnedPlaces.length >= MAX_PINNED_PLACES || isTargetPinned
            }
            onClick={() => {
              setPinLabelInput('')
              setPinFormOpen((prev) => !prev)
            }}
            title={
              pinnedPlaces.length >= MAX_PINNED_PLACES
                ? 'Maximum 4 pinned places reached'
                : isTargetPinned
                  ? 'Current coordinate is already pinned'
                  : 'Pin current coordinate'
            }
            className="inline-flex items-center gap-1 rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 py-0.5 text-[11px] font-medium text-slate-100 transition-colors hover:bg-white/[0.14] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus aria-hidden="true" className="h-3 w-3 text-sky-300" />
            <span>
              {isTargetPinned
                ? 'Pinned'
                : pinnedPlaces.length >= MAX_PINNED_PLACES
                  ? '4/4'
                  : 'Pin Place'}
            </span>
          </button>
        </nav>
      </div>
    </>
  )
}
