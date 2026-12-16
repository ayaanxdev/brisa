import { useEffect, useRef } from 'react'
import maplibregl, {
  type GeoJSONSource,
  type Map as MapLibreMap,
  type Marker,
  type StyleSpecification,
} from 'maplibre-gl'
import type { CurrentAirResponse, HotspotItem } from '../types/air'
import {
  buildSmokeConeCoords,
  buildUpwindSectorCoords,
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
    name: 'Brisa Fallback Dark Spatial Grid',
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

interface BrisaMapProps {
  target: { lat: number; lon: number; zoom?: number }
  air: CurrentAirResponse | null
  hotspots: HotspotItem[]
  drawerOpen: boolean
  panelCollapsed: boolean
  onSelectCoord: (lat: number, lon: number) => void
  onMapStyleStatus: (status: 'openfreemap' | 'fallback') => void
}

const EMPTY_FC: GeoJSON.FeatureCollection = {
  type: 'FeatureCollection',
  features: [],
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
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
      if (targetEl?.closest('.maplibregl-marker')) return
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
            <div class="font-semibold text-white">${escapeHtml(s.station_name)}</div>
            <div class="text-slate-200">PM2.5: <span class="font-semibold text-sky-300">${s.pm25_ug_m3} µg/m³</span></div>
            <div class="text-slate-300">Weight share: ${(s.weight_share * 100).toFixed(1)}% · ${s.distance_km} km · ${s.age_hours.toFixed(1)}h old</div>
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
            <div class="font-semibold text-rose-200 line-through">${escapeHtml(s.station_name)}</div>
            <div class="text-rose-200">${s.kind === 'spike' ? 'Rejected: >3x median & +25 µg/m³' : 'Excluded: >6h stale or invalid'}</div>
            <div class="text-slate-300">Distance: ${s.distance_km} km</div>
          </div>
        `)
        markersRef.current.push(
          new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([s.lon, s.lat])
            .setPopup(popup)
            .addTo(map),
        )
      }

      // NASA FIRMS hotspots markers
      for (const h of activeHotspots) {
        const upwind = isWithinUpwindCone(
          target.lat,
          target.lon,
          h.latitude,
          h.longitude,
          windFrom,
          60,
        )
        const el = document.createElement('div')
        el.className = 'cursor-pointer select-none'
        el.innerHTML = `
          <div class="flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold tabular-nums backdrop-blur-md shadow-[0_6px_18px_rgba(0,0,0,0.55)] ${
            upwind
              ? 'bg-rose-950/90 border border-rose-400/70 text-rose-100'
              : 'bg-amber-950/90 border border-amber-400/60 text-amber-100'
          }">
            <span class="${upwind ? 'text-rose-300' : 'text-amber-300'}">${ICON_FLAME}</span>
            <span>${h.frp != null ? `${h.frp.toFixed(0)} MW` : 'FIRMS'}</span>
          </div>
        `
        const popup = new maplibregl.Popup({ offset: 12, closeButton: false }).setHTML(`
          <div class="text-xs space-y-1 tabular-nums">
            <div class="font-semibold text-amber-200">NASA FIRMS Thermal Hotspot</div>
            <div class="text-slate-200">FRP: <span class="font-semibold">${h.frp ?? '--'} MW</span> · Brightness: ${h.brightness ?? '--'} K</div>
            <div class="text-slate-300">${h.distance_km} km · Bearing ${h.bearing_from_target_deg}° · ${h.satellite ?? 'VIIRS'}</div>
            ${upwind ? '<div class="text-rose-300 font-medium">Upwind of target (±60° plume risk)</div>' : ''}
          </div>
        `)
        markersRef.current.push(
          new maplibregl.Marker({ element: el, anchor: 'center' })
            .setLngLat([h.longitude, h.latitude])
            .setPopup(popup)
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

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 h-full w-full bg-[#060a12]"
      aria-label="Brisa interactive air quality map"
    />
  )
}
