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
import type {
  CurrentAirResponse,
  HotspotItem,
  PinnedPlace,
  RouteComparisonResponse,
} from '../types/air'
import { MAX_PINNED_PLACES } from '../lib/pinnedPlaces'
import {
  buildSmokeConeCoords,
  buildUpwindSectorCoords,
  compassLabel,
  coordsMatchWithin,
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
          'background-color': '#09090b',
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

const QUICK_PIN_LABELS = ['Home', 'Work', 'Campus', 'Park'] as const

interface RouteEndpointCoord {
  lat: number
  lon: number
  label?: string
}

interface BrisaMapProps {
  target: { lat: number; lon: number; zoom?: number; seq?: number }
  air: CurrentAirResponse | null
  hotspots: HotspotItem[]
  drawerOpen: boolean
  panelCollapsed: boolean
  anyPanelOpen?: boolean
  pinnedPlaces: PinnedPlace[]
  onSavePinnedPlace: (label: string) => void
  onRemovePinnedPlace: (id: string) => void
  onRestorePinnedPlace?: (
    place: PinnedPlace,
  ) => 'restored' | 'limit' | 'duplicate'
  routeData?: RouteComparisonResponse | null
  isRoutingActive?: boolean
  selectedRouteId?: string | null
  onSelectRoute?: (routeId: string) => void
  routeOrigin?: RouteEndpointCoord | null
  routeDestination?: RouteEndpointCoord | null
  pickingEndpoint?: 'origin' | 'destination' | null
  onPickRouteCoord?: (lat: number, lon: number) => void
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
    coordsMatchWithin(
      { lat: a.latitude, lon: a.longitude },
      { lat: b.latitude, lon: b.longitude },
    ) &&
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
  anyPanelOpen,
  pinnedPlaces,
  onSavePinnedPlace,
  onRemovePinnedPlace,
  onRestorePinnedPlace,
  routeData = null,
  isRoutingActive = false,
  selectedRouteId = null,
  onSelectRoute,
  routeOrigin = null,
  routeDestination = null,
  pickingEndpoint = null,
  onPickRouteCoord,
  onSelectCoord,
  onRefreshTarget,
  onMapStyleStatus,
}: BrisaMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const markersRef = useRef<Marker[]>([])
  const stationMarkerElsRef = useRef<HTMLElement[]>([])
  const routeMarkersRef = useRef<Marker[]>([])
  const routingDimmed = Boolean(
    isRoutingActive || (routeData != null && routeData.routes.length > 0),
  )
  const routingDimmedRef = useRef(routingDimmed)
  routingDimmedRef.current = routingDimmed
  const styleReadyRef = useRef(false)
  const usedFallbackRef = useRef(false)
  const prevTargetRef = useRef<{
    lat: number
    lon: number
    zoom?: number
    seq?: number
  } | null>(null)
  const prevRouteDataRef = useRef<RouteComparisonResponse | null>(null)
  const onSelectCoordRef = useRef(onSelectCoord)
  onSelectCoordRef.current = onSelectCoord
  const onStyleStatusRef = useRef(onMapStyleStatus)
  onStyleStatusRef.current = onMapStyleStatus
  const pickingEndpointRef = useRef(pickingEndpoint)
  pickingEndpointRef.current = pickingEndpoint
  const onPickRouteCoordRef = useRef(onPickRouteCoord)
  onPickRouteCoordRef.current = onPickRouteCoord
  const onSelectRouteRef = useRef(onSelectRoute)
  onSelectRouteRef.current = onSelectRoute

  const [selectedHotspot, setSelectedHotspot] = useState<HotspotItem | null>(
    null,
  )
  const [hotspotScreenPos, setHotspotScreenPos] = useState<{
    x: number
    y: number
  } | null>(null)
  const [copiedBrief, setCopiedBrief] = useState(false)

  const [pinFormOpen, setPinFormOpen] = useState(false)
  const [pinLabelInput, setPinLabelInput] = useState('')
  const pinInputRef = useRef<HTMLInputElement | null>(null)
  const [unpinnedUndo, setUnpinnedUndo] = useState<PinnedPlace | null>(null)
  const [pinNotice, setPinNotice] = useState<string | null>(null)
  const undoTimerRef = useRef<number | null>(null)
  const noticeTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (undoTimerRef.current != null) {
        window.clearTimeout(undoTimerRef.current)
      }
      if (noticeTimerRef.current != null) {
        window.clearTimeout(noticeTimerRef.current)
      }
    }
  }, [])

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

      if (!map.getSource('route-lines')) {
        map.addSource('route-lines', { type: 'geojson', data: EMPTY_FC })
        map.addLayer({
          id: 'route-lines-hit',
          type: 'line',
          source: 'route-lines',
          layout: {
            'line-cap': 'round',
            'line-join': 'round',
          },
          paint: {
            'line-color': 'rgba(0, 0, 0, 0)',
            'line-width': 16,
          },
        })
        map.addLayer({
          id: 'route-lines-glow',
          type: 'line',
          source: 'route-lines',
          layout: {
            'line-cap': 'round',
            'line-join': 'round',
          },
          paint: {
            'line-color': [
              'case',
              ['boolean', ['get', 'is_cleanest'], false],
              '#10b981',
              '#f59e0b',
            ],
            'line-width': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              11,
              ['boolean', ['get', 'is_cleanest'], false],
              9,
              6,
            ],
            'line-blur': 5,
            'line-opacity': [
              'case',
              ['boolean', ['get', 'is_cleanest'], false],
              0.42,
              ['boolean', ['get', 'is_selected'], false],
              0.28,
              0.08,
            ],
          },
        })
        map.addLayer({
          id: 'route-lines-fastest',
          type: 'line',
          source: 'route-lines',
          filter: ['!', ['boolean', ['get', 'is_cleanest'], false]],
          layout: {
            'line-cap': 'round',
            'line-join': 'round',
          },
          paint: {
            'line-color': [
              'case',
              ['boolean', ['get', 'is_fastest'], false],
              '#f59e0b',
              '#94a3b8',
            ],
            'line-width': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              4.5,
              3.0,
            ],
            'line-dasharray': [2.5, 2],
            'line-opacity': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              0.94,
              0.74,
            ],
          },
        })
        map.addLayer({
          id: 'route-lines-cleanest',
          type: 'line',
          source: 'route-lines',
          filter: ['boolean', ['get', 'is_cleanest'], false],
          layout: {
            'line-cap': 'round',
            'line-join': 'round',
          },
          paint: {
            'line-color': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              '#34d399',
              '#2dd4bf',
            ],
            'line-width': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              5.5,
              4.2,
            ],
            'line-opacity': 0.98,
          },
        })
      }

      if (!map.getSource('route-sample-points')) {
        map.addSource('route-sample-points', { type: 'geojson', data: EMPTY_FC })
        map.addLayer({
          id: 'route-sample-points-circle',
          type: 'circle',
          source: 'route-sample-points',
          paint: {
            'circle-radius': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              5.2,
              3.4,
            ],
            'circle-color': [
              'step',
              ['get', 'pm25'],
              '#34d399',
              30,
              '#2dd4bf',
              60,
              '#fbbf24',
              90,
              '#fb923c',
              120,
              '#fb7185',
            ],
            'circle-stroke-color': '#09090b',
            'circle-stroke-width': 1.5,
            'circle-opacity': [
              'case',
              ['boolean', ['get', 'is_selected'], false],
              0.98,
              0.68,
            ],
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

    map.on('mouseenter', 'route-lines-hit', () => {
      if (!pickingEndpointRef.current) {
        map.getCanvas().style.cursor = 'pointer'
      }
    })
    map.on('mouseleave', 'route-lines-hit', () => {
      map.getCanvas().style.cursor = pickingEndpointRef.current ? 'crosshair' : ''
    })

    map.on('click', (evt) => {
      const targetEl = evt.originalEvent.target as HTMLElement | null
      if (
        targetEl?.closest('.maplibregl-marker') ||
        targetEl?.closest('.maplibregl-popup')
      ) {
        return
      }
      if (pickingEndpointRef.current && onPickRouteCoordRef.current) {
        const wrapped = evt.lngLat.wrap()
        setSelectedHotspot(null)
        onPickRouteCoordRef.current(wrapped.lat, wrapped.lng)
        return
      }
      if (map.getLayer('route-lines-hit')) {
        const hits = map.queryRenderedFeatures(evt.point, {
          layers: ['route-lines-hit'],
        })
        const hitRouteId = hits[0]?.properties?.id
        if (typeof hitRouteId === 'string' && onSelectRouteRef.current) {
          onSelectRouteRef.current(hitRouteId)
          return
        }
      }
      const wrapped = evt.lngLat.wrap()
      setSelectedHotspot(null)
      onSelectCoordRef.current(wrapped.lat, wrapped.lng)
    })

    return () => {
      window.clearTimeout(styleTimeout)
      for (const m of markersRef.current) m.remove()
      markersRef.current = []
      for (const m of routeMarkersRef.current) m.remove()
      routeMarkersRef.current = []
      map.remove()
      mapRef.current = null
      styleReadyRef.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Frame target cleanly on coordinate/pin jumps even if routeData is retained from a closed panel
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const prev = prevTargetRef.current
    const targetChanged =
      prev == null ||
      prev.lat !== target.lat ||
      prev.lon !== target.lon ||
      prev.zoom !== target.zoom ||
      prev.seq !== target.seq
    prevTargetRef.current = {
      lat: target.lat,
      lon: target.lon,
      zoom: target.zoom,
      seq: target.seq,
    }
    if (!targetChanged && routeData && routeData.routes.length > 0) return
    map.flyTo({
      center: [target.lon, target.lat],
      zoom: target.zoom ?? Math.max(map.getZoom(), 10.6),
      padding: computeCameraPadding(drawerOpen, panelCollapsed),
      duration: 850,
      essential: true,
    })
  }, [
    target.lat,
    target.lon,
    target.zoom,
    target.seq,
    drawerOpen,
    panelCollapsed,
    routeData,
  ])

  // Sync GeoJSON math layers + crisp HTML markers
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    const syncOverlays = () => {
      const airMatchesTarget =
        air != null && coordsMatchWithin(air.coordinates, target)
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
      stationMarkerElsRef.current = []

      // Target reticle marker (kept independent of loaded response coordinates)
      const targetEl = document.createElement('div')
      targetEl.className = 'relative pointer-events-none'
      targetEl.innerHTML = `
        <div class="target-pulse absolute left-0 top-0 h-10 w-10 rounded-full border border-white/50 bg-white/10"></div>
        <div class="absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 h-4 w-4 rounded-full border-2 border-[#09090b] bg-white shadow-sm"></div>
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
        el.className = 'cursor-pointer select-none transition-opacity duration-200'
        if (routingDimmedRef.current) {
          el.style.opacity = '0.2'
        }
        stationMarkerElsRef.current.push(el)
        const sharePct = Math.round(s.weight_share * 100)
        el.innerHTML = `
          <div class="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium tabular-nums transition-transform duration-150 hover:scale-105 ${
            upwind
              ? 'bg-[#111113]/95 border border-sky-500/25 text-[#FAFAFA]'
              : 'bg-[#111113]/95 border border-white/[0.08] text-[#FAFAFA]'
          }">
            ${
              upwind
                ? ICON_WIND
                : '<span class="h-2 w-2 rounded-full bg-teal-400"></span>'
            }
            <span class="font-semibold">${s.pm25_ug_m3.toFixed(1)}</span>
            <span class="${upwind ? 'text-sky-400' : 'text-[#8E95A2]'}">${sharePct}% · ${s.distance_km.toFixed(1)}km</span>
            ${
              upwind
                ? '<span class="ml-0.5 rounded-md bg-sky-500/10 px-1.5 py-0.5 text-[9px] font-semibold tracking-wider text-sky-400 border border-sky-500/20">Upwind</span>'
                : ''
            }
          </div>
        `
        const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(`
          <div class="text-xs space-y-1 tabular-nums">
            <div class="font-semibold text-white">${escapeHtml(String(s.station_name ?? ''))}</div>
            <div class="text-zinc-200">PM2.5: <span class="font-semibold text-sky-300">${formatSafeNumber(s.pm25_ug_m3, 1)} µg/m³</span></div>
            <div class="text-zinc-400">Weight share: ${formatSafeNumber(Number(s.weight_share) * 100, 1)}% · ${formatSafeNumber(s.distance_km, 1)} km · ${formatSafeNumber(s.age_hours, 1)}h old</div>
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
        el.className = 'cursor-pointer select-none transition-opacity duration-200'
        if (routingDimmedRef.current) {
          el.style.opacity = '0.18'
        }
        stationMarkerElsRef.current.push(el)
        const valText =
          s.pm25_ug_m3 != null
            ? `${s.pm25_ug_m3.toFixed(0)} µg/m³`
            : s.age_hours != null
              ? `${s.age_hours.toFixed(1)}h`
              : 'Excluded'
        el.innerHTML = `
          <div class="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] tabular-nums bg-[#111113]/95 border border-rose-500/25 text-rose-400">
            ${ICON_BAN}
            <span class="line-through decoration-rose-400 decoration-2 text-rose-400/90">${escapeHtml(valText)}</span>
            <span class="text-[9px] tracking-wider text-rose-400 font-semibold">${s.kind === 'spike' ? 'Spike' : 'Stale'}</span>
          </div>
        `
        const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(`
          <div class="text-xs space-y-1 tabular-nums">
            <div class="font-semibold text-rose-200 line-through">${escapeHtml(String(s.station_name ?? ''))}</div>
            <div class="text-rose-200">${s.kind === 'spike' ? 'Rejected: >3x median & +25 µg/m³' : 'Excluded: >6h stale or invalid'}</div>
            <div class="text-zinc-400">Distance: ${formatSafeNumber(s.distance_km, 1)} km</div>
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
          <div class="flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums bg-[#111113]/95 shadow-[0_6px_18px_rgba(0,0,0,0.55)] transition-transform duration-150 hover:scale-105 ${
            upwind
              ? 'border border-rose-400/70 text-rose-100'
              : 'border border-amber-400/60 text-amber-100'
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
      // Apply current routing dim state to spider line layers once synced
      const dim = routingDimmedRef.current
      if (map.getLayer('station-lines-core')) {
        map.setPaintProperty(
          'station-lines-core',
          'line-opacity',
          dim
            ? ['*', ['coalesce', ['get', 'line_opacity'], 0.82], 0.2]
            : ['coalesce', ['get', 'line_opacity'], 0.82],
        )
      }
      if (map.getLayer('station-lines-glow')) {
        map.setPaintProperty('station-lines-glow', 'line-opacity', dim ? 0.14 : 1)
      }
      if (map.getLayer('excluded-lines-layer')) {
        map.setPaintProperty('excluded-lines-layer', 'line-opacity', dim ? 0.16 : 1)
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

  // Auto-dim station spider lines and non-essential labels while routing
  useEffect(() => {
    const map = mapRef.current
    for (const el of stationMarkerElsRef.current) {
      el.style.opacity = routingDimmed ? '0.2' : '1'
    }
    if (!map || !styleReadyRef.current) return

    if (map.getLayer('station-lines-core')) {
      map.setPaintProperty(
        'station-lines-core',
        'line-opacity',
        routingDimmed
          ? ['*', ['coalesce', ['get', 'line_opacity'], 0.82], 0.2]
          : ['coalesce', ['get', 'line_opacity'], 0.82],
      )
    }
    if (map.getLayer('station-lines-glow')) {
      map.setPaintProperty(
        'station-lines-glow',
        'line-opacity',
        routingDimmed ? 0.14 : 1,
      )
    }
    if (map.getLayer('excluded-lines-layer')) {
      map.setPaintProperty(
        'excluded-lines-layer',
        'line-opacity',
        routingDimmed ? 0.16 : 1,
      )
    }
  }, [routingDimmed])

  // Update map cursor while picking Point A / Point B
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    map.getCanvas().style.cursor = pickingEndpoint ? 'crosshair' : ''
  }, [pickingEndpoint])

  // Sync Clean-Air Route GeoJSON layers + A/B markers
  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    const buildEndpointMarker = (
      letter: 'A' | 'B',
      coord: RouteEndpointCoord,
    ): Marker => {
      const wrapper = document.createElement('div')
      wrapper.className = 'pointer-events-none select-none'

      const badge = document.createElement('div')
      badge.className =
        letter === 'A'
          ? 'flex h-7 w-7 items-center justify-center rounded-full border-2 border-white bg-emerald-500 text-xs font-bold text-zinc-950 shadow-sm'
          : 'flex h-7 w-7 items-center justify-center rounded-full border-2 border-white bg-amber-400 text-xs font-bold text-zinc-950 shadow-sm'
      badge.textContent = letter
      wrapper.appendChild(badge)

      if (coord.label) {
        const tag = document.createElement('div')
        tag.className =
          'mt-1 rounded-md border border-white/[0.08] bg-[#111113]/92 px-2 py-0.5 text-[10px] font-medium text-[#FAFAFA] whitespace-nowrap'
        tag.textContent = coord.label
        wrapper.appendChild(tag)
        wrapper.className = 'pointer-events-none select-none flex flex-col items-center'
      }

      return new maplibregl.Marker({ element: wrapper, anchor: 'center' })
        .setLngLat([coord.lon, coord.lat])
        .addTo(map)
    }

    const syncRoutes = () => {
      const linesSource = map.getSource('route-lines') as GeoJSONSource | undefined
      const ptsSource = map.getSource('route-sample-points') as
        | GeoJSONSource
        | undefined

      if (linesSource) {
        if (routeData && routeData.routes.length > 0) {
          // Order non-cleanest routes first so Cleanest Route renders crisp on top
          const ordered = [...routeData.routes].sort((a, b) =>
            a.is_cleanest === b.is_cleanest ? 0 : a.is_cleanest ? 1 : -1,
          )
          linesSource.setData({
            type: 'FeatureCollection',
            features: ordered.map((r) => ({
              type: 'Feature',
              properties: {
                id: r.id,
                is_cleanest: r.is_cleanest,
                is_fastest: r.is_fastest,
                is_selected: r.id === selectedRouteId,
              },
              geometry: r.geometry,
            })),
          })
        } else {
          linesSource.setData(EMPTY_FC)
        }
      }

      if (ptsSource) {
        if (routeData && routeData.routes.length > 0) {
          const pointFeatures: GeoJSON.Feature<GeoJSON.Point>[] = []
          for (const r of routeData.routes) {
            const isSelected = r.id === selectedRouteId
            for (const sp of r.sampled_points) {
              pointFeatures.push({
                type: 'Feature',
                properties: {
                  route_id: r.id,
                  pm25: sp.pm25_ug_m3,
                  is_selected: isSelected,
                },
                geometry: {
                  type: 'Point',
                  coordinates: [sp.lon, sp.lat],
                },
              })
            }
          }
          ptsSource.setData({
            type: 'FeatureCollection',
            features: pointFeatures,
          })
        } else {
          ptsSource.setData(EMPTY_FC)
        }
      }

      for (const m of routeMarkersRef.current) m.remove()
      routeMarkersRef.current = []
      if (routeOrigin) {
        routeMarkersRef.current.push(buildEndpointMarker('A', routeOrigin))
      }
      if (routeDestination) {
        routeMarkersRef.current.push(buildEndpointMarker('B', routeDestination))
      }
    }

    if (styleReadyRef.current) {
      syncRoutes()
    } else {
      const onceLoaded = () => syncRoutes()
      map.once('style.load', onceLoaded)
      return () => {
        map.off('style.load', onceLoaded)
      }
    }
  }, [routeData, selectedRouteId, routeOrigin, routeDestination])

  // Fit map bounds around active corridor routes when new route comparison arrives
  useEffect(() => {
    const map = mapRef.current
    const prevRouteData = prevRouteDataRef.current
    prevRouteDataRef.current = routeData
    if (!map || !routeData || routeData.routes.length === 0) return
    if (routeData === prevRouteData) return

    const bounds = new maplibregl.LngLatBounds()
    let hasPoint = false
    for (const r of routeData.routes) {
      for (const coord of r.geometry.coordinates) {
        bounds.extend([coord[0], coord[1]])
        hasPoint = true
      }
    }
    if (!hasPoint) return

    map.fitBounds(bounds, {
      padding: computeCameraPadding(drawerOpen, panelCollapsed),
      maxZoom: 15.2,
      duration: 750,
    })
  }, [routeData, drawerOpen, panelCollapsed])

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
    () => pinnedPlaces.some((p) => coordsMatchWithin(p, target, 0.002)),
    [pinnedPlaces, target.lat, target.lon],
  )

  const handleSavePin = (rawLabel?: string) => {
    const label = (rawLabel ?? pinLabelInput).trim().slice(0, 18)
    if (!label || pinnedPlaces.length >= MAX_PINNED_PLACES || isTargetPinned) {
      return
    }
    onSavePinnedPlace(label)
    setPinLabelInput('')
    setPinFormOpen(false)
  }

  const handleUnpin = (place: PinnedPlace) => {
    if (undoTimerRef.current != null) {
      window.clearTimeout(undoTimerRef.current)
    }
    if (noticeTimerRef.current != null) {
      window.clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    setPinNotice(null)
    onRemovePinnedPlace(place.id)
    setUnpinnedUndo(place)
    undoTimerRef.current = window.setTimeout(() => {
      setUnpinnedUndo(null)
      undoTimerRef.current = null
    }, 4000)
  }

  const handleUndoUnpin = () => {
    if (!unpinnedUndo) return
    const targetPlace = unpinnedUndo
    if (undoTimerRef.current != null) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    const result = onRestorePinnedPlace?.(targetPlace)
    setUnpinnedUndo(null)
    if (result === 'limit') {
      if (noticeTimerRef.current != null) {
        window.clearTimeout(noticeTimerRef.current)
      }
      setPinNotice(
        `Cannot restore "${targetPlace.label}" — max ${MAX_PINNED_PLACES} pinned places reached.`,
      )
      noticeTimerRef.current = window.setTimeout(() => {
        setPinNotice(null)
        noticeTimerRef.current = null
      }, 4000)
    }
  }

  const handleJumpPinned = (place: PinnedPlace) => {
    const sameSpot = coordsMatchWithin(place, target)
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
        className="fixed inset-0 h-full w-full bg-[#09090b]"
        aria-label={`${BRAND.name} interactive air quality map`}
      />

      {/* Upwind Attribution Brief Popover on FIRMS Hotspot Click */}
      {selectedHotspot && clampedPopoverStyle && (
        <div
          role="dialog"
          aria-label="FIRMS hotspot upwind attribution brief"
          style={clampedPopoverStyle}
          className="glass-panel pointer-events-auto fixed z-20 w-[304px] rounded-xl p-3.5 text-[#FAFAFA]"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-400">
                <Flame aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">NASA FIRMS Hotspot</span>
              </div>
              <div className="mt-0.5 tabular-nums text-[11px] text-[#8E95A2]">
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
              <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                Distance
              </div>
              <div className="mt-0.5 font-semibold text-[#FAFAFA]">
                {selectedHotspot.distance_km.toFixed(1)} km
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                Bearing
              </div>
              <div className="mt-0.5 inline-flex items-center gap-1 font-semibold text-[#FAFAFA]">
                <Compass
                  aria-hidden="true"
                  className="h-3 w-3 text-[#A1A1AA]"
                />
                {Math.round(selectedHotspot.bearing_from_target_deg)}°{' '}
                {compassLabel(selectedHotspot.bearing_from_target_deg)}
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                Live Wind
              </div>
              <div className="mt-0.5 inline-flex items-center gap-1 text-[#FAFAFA]">
                <Wind aria-hidden="true" className="h-3 w-3 text-[#A1A1AA]" />
                {windSpeedMs != null ? `${windSpeedMs.toFixed(1)} m/s` : '--'}
              </div>
            </div>
            <div>
              <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                Radiative Power
              </div>
              <div className="mt-0.5 text-[#FAFAFA]">
                {selectedHotspot.frp != null
                  ? `${selectedHotspot.frp.toFixed(1)} MW`
                  : '-- MW'}
              </div>
            </div>
          </div>

          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span
              className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[10px] font-medium ${
                windFromDeg == null
                  ? 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]'
                  : selectedHotspotUpwind
                    ? 'border-rose-500/20 bg-rose-500/10 text-rose-400'
                    : 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]'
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
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#18181B] px-3 py-1.5 text-xs font-medium text-[#FAFAFA] transition-colors hover:bg-white/[0.06]"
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
        className={`pointer-events-none fixed bottom-4 inset-x-4 z-10 flex-col items-center gap-2 ${
          (anyPanelOpen ?? (drawerOpen || !panelCollapsed)) ? 'hidden lg:flex' : 'flex'
        } ${desktopLeftInset} ${desktopRightInset}`}
      >
        {unpinnedUndo && (
          <div
            role="status"
            aria-live="polite"
            className="glass-pill pointer-events-auto flex items-center gap-2.5 rounded-xl px-3 py-1.5 text-xs text-[#FAFAFA]"
          >
            <span className="text-[#A1A1AA]">
              Unpinned <strong className="font-medium text-[#FAFAFA]">{unpinnedUndo.label}</strong>
            </span>
            <button
              type="button"
              onClick={handleUndoUnpin}
              className="rounded-md border border-white/[0.14] bg-white/[0.08] px-2 py-0.5 text-[11px] font-medium text-[#FAFAFA] transition-colors hover:bg-white/[0.14]"
            >
              Undo
            </button>
          </div>
        )}

        {pinNotice && (
          <div
            role="status"
            aria-live="polite"
            className="glass-pill pointer-events-auto flex items-center gap-2 rounded-xl border-amber-500/25 px-3 py-1.5 text-xs text-amber-300"
          >
            <span>{pinNotice}</span>
            <button
              type="button"
              onClick={() => {
                if (noticeTimerRef.current != null) {
                  window.clearTimeout(noticeTimerRef.current)
                  noticeTimerRef.current = null
                }
                setPinNotice(null)
              }}
              aria-label="Dismiss notice"
              className="inline-flex h-4 w-4 items-center justify-center rounded text-amber-300/80 hover:text-amber-200"
            >
              <X aria-hidden="true" className="h-3 w-3" />
            </button>
          </div>
        )}

        {pinFormOpen && (
          <form
            onSubmit={(evt) => {
              evt.preventDefault()
              handleSavePin()
            }}
            className="glass-pill pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-xl px-3 py-2 text-xs text-[#FAFAFA]"
          >
            <input
              ref={pinInputRef}
              type="text"
              maxLength={18}
              value={pinLabelInput}
              onChange={(evt) => setPinLabelInput(evt.target.value)}
              placeholder="Label (e.g. Home)"
              aria-label="Pinned place label"
              className="w-32 rounded-md border border-white/[0.08] bg-[#18181B] px-2.5 py-1 text-xs text-[#FAFAFA] placeholder:text-[#8E95A2] focus:border-white/[0.14] focus:outline-none"
            />
            <div className="flex items-center gap-1">
              {QUICK_PIN_LABELS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleSavePin(preset)}
                  className="rounded-md border border-white/[0.08] bg-[#18181B] px-2 py-0.5 text-[11px] text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA]"
                >
                  {preset}
                </button>
              ))}
            </div>
            <button
              type="submit"
              disabled={!pinLabelInput.trim()}
              className="rounded-md border border-white/[0.14] bg-white/[0.08] px-2.5 py-1 text-[11px] font-medium text-[#FAFAFA] transition-colors hover:bg-white/[0.12] disabled:opacity-40"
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
          className="glass-pill pointer-events-auto flex max-w-full flex-wrap items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs text-[#FAFAFA]"
        >
          <span className="inline-flex items-center gap-1 pr-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#8E95A2]">
            <Bookmark aria-hidden="true" className="h-3 w-3 text-[#8E95A2]" />
            <span className="hidden sm:inline">Pinned</span>
          </span>

          {pinnedPlaces.map((place) => {
            const active = coordsMatchWithin(place, target, 0.002)
            return (
              <div
                key={place.id}
                className={`inline-flex items-center rounded-md border transition-colors ${
                  active
                    ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                    : 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => handleJumpPinned(place)}
                  aria-pressed={active}
                  aria-label={`Jump to pinned place ${place.label} (${place.lat.toFixed(4)}, ${place.lon.toFixed(4)})`}
                  className="inline-flex items-center gap-1 rounded-l-md py-0.5 pl-2 pr-1.5 text-[11px] font-medium hover:text-[#FAFAFA]"
                >
                  <MapPin aria-hidden="true" className="h-3 w-3 text-[#A1A1AA]" />
                  <span>{place.label}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleUnpin(place)}
                  aria-label={`Unpin ${place.label}`}
                  title={`Unpin ${place.label}`}
                  className="inline-flex h-5 w-5 items-center justify-center rounded-r-md pr-0.5 text-[#8E95A2] transition-colors hover:text-rose-400"
                >
                  <X aria-hidden="true" className="h-3 w-3" />
                </button>
              </div>
            )
          })}

          {pinnedPlaces.length === 0 && !pinFormOpen && (
            <span className="px-1 text-[11px] text-[#8E95A2]">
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
            className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-[#18181B] px-2.5 py-0.5 text-[11px] font-medium text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus aria-hidden="true" className="h-3 w-3 text-[#A1A1AA]" />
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
