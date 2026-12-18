import { useEffect, useId, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowUpDown,
  Bike,
  ExternalLink,
  Footprints,
  Loader2,
  MapPin,
  Navigation,
  RotateCcw,
  Route,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import type {
  GeocodeResult,
  PinnedPlace,
  RouteComparisonItem,
  RouteComparisonResponse,
  TravelMode,
} from '../types/air'
import { searchGeocodePlaces } from '../lib/api'

export interface RouteEndpoint {
  lat: number
  lon: number
  label?: string
}

interface CleanRoutePanelProps {
  open: boolean
  onClose: () => void
  travelMode: TravelMode
  onTravelModeChange: (mode: TravelMode) => void
  origin: RouteEndpoint | null
  destination: RouteEndpoint | null
  pickingEndpoint: 'origin' | 'destination' | null
  onTogglePickEndpoint: (target: 'origin' | 'destination') => void
  onSetOrigin: (pt: RouteEndpoint | null) => void
  onSetDestination: (pt: RouteEndpoint | null) => void
  onSwapEndpoints: () => void
  onClearRoute: () => void
  currentTarget: { lat: number; lon: number }
  pinnedPlaces: PinnedPlace[]
  routeData: RouteComparisonResponse | null
  selectedRouteId: string | null
  onSelectRoute: (routeId: string) => void
  loading: boolean
  error: string | null
  isSimulatedFallback: boolean
}

function formatEndpointCoord(pt: RouteEndpoint | null): string {
  if (!pt) return 'Not set'
  const coord = `${pt.lat.toFixed(4)}, ${pt.lon.toFixed(4)}`
  return pt.label ? `${pt.label} (${coord})` : coord
}

function formatMinutesCompact(minutes: number): string {
  const rounded = Math.round(minutes * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function getDoseBarColor(whoPct: number): string {
  if (whoPct <= 10) return 'bg-emerald-400'
  if (whoPct <= 25) return 'bg-teal-400'
  if (whoPct <= 50) return 'bg-amber-400'
  if (whoPct <= 85) return 'bg-orange-400'
  return 'bg-rose-400'
}

function getSourceBadge(
  routeData: RouteComparisonResponse | null,
  isSimulatedFallback: boolean,
): { label: string; className: string } | null {
  if (!routeData) return null
  if (routeData.source_type === 'simulated' || isSimulatedFallback) {
    return {
      label: 'SIMULATED CORRIDOR',
      className: 'border-amber-500/20 bg-amber-500/10 text-amber-400',
    }
  }
  if (routeData.source_type === 'live_fused') {
    return {
      label: 'LIVE FUSED',
      className: 'border-emerald-500/20 bg-emerald-500/10 text-emerald-400',
    }
  }
  if (routeData.source_type === 'cached') {
    return {
      label: 'CACHED',
      className: 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]',
    }
  }
  return {
    label: 'REGIONAL EST',
    className: 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]',
  }
}

function routeCardTitle(route: RouteComparisonItem, index: number): string {
  if (route.is_cleanest && route.is_fastest) return 'Optimal Corridor'
  if (route.is_cleanest) return 'Cleanest Corridor'
  if (route.is_fastest) return 'Fastest Corridor'
  return `Alternative ${index + 1}`
}

function sampleInteriorWaypoints(
  coordinates: [number, number][],
  origin: { lat: number; lon: number },
  destination: { lat: number; lon: number },
  maxWaypoints = 3,
): string[] {
  const valid = coordinates.filter(
    (pt): pt is [number, number] =>
      Array.isArray(pt) &&
      pt.length >= 2 &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1]),
  )
  if (valid.length < 3) return []

  const interior = valid.slice(1, -1)
  const count = Math.min(maxWaypoints, interior.length)
  const selectedIndices: number[] = []
  for (let i = 1; i <= count; i += 1) {
    const idx = Math.min(
      interior.length - 1,
      Math.max(0, Math.round((i / (count + 1)) * (interior.length - 1))),
    )
    if (!selectedIndices.includes(idx)) {
      selectedIndices.push(idx)
    }
  }

  const originKey = `${origin.lat.toFixed(5)},${origin.lon.toFixed(5)}`
  const destKey = `${destination.lat.toFixed(5)},${destination.lon.toFixed(5)}`
  const waypoints: string[] = []
  for (const idx of selectedIndices) {
    const [lon, lat] = interior[idx]
    const formatted = `${lat.toFixed(5)},${lon.toFixed(5)}`
    if (
      formatted !== originKey &&
      formatted !== destKey &&
      waypoints[waypoints.length - 1] !== formatted
    ) {
      waypoints.push(formatted)
    }
  }
  return waypoints
}

function buildGoogleMapsDirectionsUrl(
  routeData: RouteComparisonResponse,
  route: RouteComparisonItem,
  travelMode: TravelMode,
): string {
  const oLat = routeData.origin.lat.toFixed(5)
  const oLon = routeData.origin.lon.toFixed(5)
  const dLat = routeData.destination.lat.toFixed(5)
  const dLon = routeData.destination.lon.toFixed(5)
  const waypoints = sampleInteriorWaypoints(
    route.geometry.coordinates,
    routeData.origin,
    routeData.destination,
    3,
  )
  const gmapsMode = travelMode === 'bike' ? 'bicycling' : 'walking'
  const base =
    `https://www.google.com/maps/dir/?api=1` +
    `&origin=${oLat},${oLon}` +
    `&destination=${dLat},${dLon}`
  const wpParam = waypoints.length > 0 ? `&waypoints=${waypoints.join('|')}` : ''
  return `${base}${wpParam}&travelmode=${gmapsMode}`
}

interface PlaceSearchInputProps {
  placeholder: string
  ariaLabel: string
  biasCenter: { lat: number; lon: number }
  onSelectPlace: (pt: RouteEndpoint) => void
}

function PlaceSearchInput({
  placeholder,
  ariaLabel,
  biasCenter,
  onSelectPlace,
}: PlaceSearchInputProps) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<GeocodeResult[]>([])
  const [openDropdown, setOpenDropdown] = useState(false)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [activeIndex, setActiveIndex] = useState(-1)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const listboxId = useId()

  useEffect(() => {
    const onPointerDown = (evt: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(evt.target as Node)
      ) {
        setOpenDropdown(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [])

  useEffect(() => {
    const trimmed = query.trim().replace(/\s+/g, ' ')
    if (trimmed.length < 2) {
      setResults([])
      setSearching(false)
      setSearchError(null)
      setActiveIndex(-1)
      return
    }

    const controller = new AbortController()
    const timerId = window.setTimeout(async () => {
      setSearching(true)
      setSearchError(null)
      try {
        const hits = await searchGeocodePlaces({
          query: trimmed,
          lat: biasCenter.lat,
          lon: biasCenter.lon,
          limit: 5,
          signal: controller.signal,
        })
        if (!controller.signal.aborted) {
          setResults(hits)
          setActiveIndex(hits.length > 0 ? 0 : -1)
          setOpenDropdown(true)
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        setResults([])
        setActiveIndex(-1)
        setSearchError(
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Place search unavailable; pick directly on map.',
        )
        setOpenDropdown(true)
      } finally {
        if (!controller.signal.aborted) {
          setSearching(false)
        }
      }
    }, 350)

    return () => {
      window.clearTimeout(timerId)
      controller.abort()
    }
  }, [query, biasCenter.lat, biasCenter.lon])

  const handleChoose = (item: GeocodeResult) => {
    onSelectPlace({
      lat: item.lat,
      lon: item.lon,
      label: item.label,
    })
    setQuery('')
    setResults([])
    setSearchError(null)
    setOpenDropdown(false)
    setActiveIndex(-1)
  }

  const trimmedLen = query.trim().length
  const showMenu =
    openDropdown && trimmedLen >= 2 && (searching || searchError != null || results.length > 0 || !searching)

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 py-1.5 focus-within:border-white/[0.14]">
        <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[#71717A]" />
        <input
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setOpenDropdown(true)
          }}
          onFocus={() => {
            if (trimmedLen >= 2) setOpenDropdown(true)
          }}
          onKeyDown={(e) => {
            if (!showMenu) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              if (results.length > 0) {
                setActiveIndex((prev) => (prev + 1) % results.length)
              }
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              if (results.length > 0) {
                setActiveIndex((prev) =>
                  prev <= 0 ? results.length - 1 : prev - 1,
                )
              }
            } else if (e.key === 'Enter' && results.length > 0) {
              e.preventDefault()
              const chosen = results[activeIndex >= 0 ? activeIndex : 0]
              if (chosen) handleChoose(chosen)
            } else if (e.key === 'Escape') {
              e.stopPropagation()
              setOpenDropdown(false)
            }
          }}
          placeholder={placeholder}
          aria-label={ariaLabel}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={Boolean(showMenu)}
          aria-controls={showMenu ? listboxId : undefined}
          className="min-w-0 flex-1 bg-transparent text-xs text-[#FAFAFA] placeholder:text-[#71717A] focus:outline-none"
        />
        {searching ? (
          <Loader2
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 animate-spin text-[#71717A]"
          />
        ) : query ? (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              setResults([])
              setSearchError(null)
              setOpenDropdown(false)
            }}
            aria-label={`Clear ${ariaLabel}`}
            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[#71717A] hover:text-[#FAFAFA]"
          >
            <X aria-hidden="true" className="h-3 w-3" />
          </button>
        ) : null}
      </div>

      {showMenu && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={`${ariaLabel} suggestions`}
          className="brisa-scroll absolute left-0 right-0 top-full z-30 mt-1 max-h-48 overflow-y-auto rounded-lg border border-white/[0.12] bg-[#111113] py-1"
        >
          {searching && results.length === 0 && (
            <li className="px-3 py-2 text-[11px] text-[#71717A]">
              Searching global places...
            </li>
          )}
          {!searching && searchError && (
            <li className="px-3 py-2 text-[11px] text-amber-400">
              {searchError}
            </li>
          )}
          {!searching && !searchError && results.length === 0 && (
            <li className="px-3 py-2 text-[11px] text-[#71717A]">
              No matching places found.
            </li>
          )}
          {results.map((item, idx) => {
            const active = idx === activeIndex
            return (
              <li
                key={`${item.label}-${item.lat}-${item.lon}-${idx}`}
                role="option"
                aria-selected={active}
              >
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleChoose(item)}
                  className={`flex w-full items-start justify-between gap-2 px-3 py-1.5 text-left transition-colors ${
                    active ? 'bg-white/[0.08]' : 'hover:bg-white/[0.06]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-[#FAFAFA]">
                      {item.label}
                    </div>
                    {item.subtitle && (
                      <div className="truncate text-[11px] text-[#71717A]">
                        {item.subtitle}
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 pt-0.5 text-[10px] text-[#71717A] tabular-nums">
                    {item.lat.toFixed(2)}, {item.lon.toFixed(2)}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export function CleanRoutePanel({
  open,
  onClose,
  travelMode,
  onTravelModeChange,
  origin,
  destination,
  pickingEndpoint,
  onTogglePickEndpoint,
  onSetOrigin,
  onSetDestination,
  onSwapEndpoints,
  onClearRoute,
  currentTarget,
  pinnedPlaces,
  routeData,
  selectedRouteId,
  onSelectRoute,
  loading,
  error,
  isSimulatedFallback,
}: CleanRoutePanelProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const sourceBadge = getSourceBadge(routeData, isSimulatedFallback)
  const quickPickTarget: 'origin' | 'destination' =
    pickingEndpoint ?? (origin ? 'destination' : 'origin')

  const assignQuickPlace = (pt: RouteEndpoint) => {
    if (quickPickTarget === 'origin') {
      onSetOrigin(pt)
    } else {
      onSetDestination(pt)
    }
  }

  return (
    <aside
      aria-label="Clean-Air Corridor Route Planner"
      className="glass-panel pointer-events-auto flex max-h-full w-full max-w-[440px] flex-col overflow-hidden rounded-xl text-[#FAFAFA]"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/[0.08] bg-[#18181B] text-[#A1A1AA]">
            <Route aria-hidden="true" className="h-3.5 w-3.5" />
          </span>
          <h2 className="truncate text-sm font-semibold tracking-tight text-[#FAFAFA]">
            Clean Route
          </h2>
          {sourceBadge && (
            <span
              className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-semibold tracking-wide ${sourceBadge.className}`}
            >
              {sourceBadge.label}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="brisa-icon-btn h-8 w-8 shrink-0"
          aria-label="Close clean route planner"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="brisa-scroll flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {/* Travel Mode Segmented Control */}
        <div className="flex items-center justify-between gap-3">
          <span className="brisa-section-label">Travel Mode</span>
          <div
            role="tablist"
            aria-label="Corridor travel mode"
            className="brisa-segmented inline-flex text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={travelMode === 'foot'}
              onClick={() => onTravelModeChange('foot')}
              className={`brisa-segmented-btn inline-flex items-center gap-1.5 px-3 py-1 ${
                travelMode === 'foot'
                  ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              <Footprints aria-hidden="true" className="h-3.5 w-3.5" />
              <span>Walking</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={travelMode === 'bike'}
              onClick={() => onTravelModeChange('bike')}
              className={`brisa-segmented-btn inline-flex items-center gap-1.5 px-3 py-1 ${
                travelMode === 'bike'
                  ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                  : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
              }`}
            >
              <Bike aria-hidden="true" className="h-3.5 w-3.5" />
              <span>Cycling</span>
            </button>
          </div>
        </div>

        {/* Point A & Point B Picker */}
        <div className="space-y-2 rounded-lg border border-white/[0.08] bg-[#09090B]/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="brisa-section-label">Corridor Endpoints</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={onSwapEndpoints}
                disabled={!origin || !destination}
                title="Swap Point A and Point B"
                aria-label="Swap origin and destination"
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#18181B] px-2 py-0.5 text-[11px] font-medium text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowUpDown aria-hidden="true" className="h-3 w-3" />
                <span>Swap</span>
              </button>
              <button
                type="button"
                onClick={onClearRoute}
                disabled={!origin && !destination}
                title="Clear destination and route overlay"
                aria-label="Clear route endpoints"
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#18181B] px-2 py-0.5 text-[11px] font-medium text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA] disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCcw aria-hidden="true" className="h-3 w-3" />
                <span>Clear</span>
              </button>
            </div>
          </div>

          {/* Origin A */}
          <div className="space-y-2 rounded-lg border border-white/[0.08] bg-[#111113] px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-emerald-500/25 bg-emerald-500/10 text-[10px] font-bold text-emerald-400">
                  A
                </span>
                <div className="min-w-0">
                  <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                    Origin
                  </div>
                  <div className="truncate text-xs text-[#FAFAFA] tabular-nums">
                    {formatEndpointCoord(origin)}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-pressed={pickingEndpoint === 'origin'}
                onClick={() => onTogglePickEndpoint('origin')}
                className={`shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  pickingEndpoint === 'origin'
                    ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                    : 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                }`}
              >
                {pickingEndpoint === 'origin' ? 'Click map...' : 'Pick A'}
              </button>
            </div>
            <PlaceSearchInput
              placeholder="Search origin place..."
              ariaLabel="Search origin place"
              biasCenter={currentTarget}
              onSelectPlace={onSetOrigin}
            />
          </div>

          {/* Destination B */}
          <div className="space-y-2 rounded-lg border border-white/[0.08] bg-[#111113] px-2.5 py-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-amber-500/25 bg-amber-500/10 text-[10px] font-bold text-amber-400">
                  B
                </span>
                <div className="min-w-0">
                  <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                    Destination
                  </div>
                  <div
                    className={`truncate text-xs tabular-nums ${
                      destination ? 'text-[#FAFAFA]' : 'text-[#71717A]'
                    }`}
                  >
                    {destination
                      ? formatEndpointCoord(destination)
                      : 'Search, choose a pin, or Pick B'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-pressed={pickingEndpoint === 'destination'}
                onClick={() => onTogglePickEndpoint('destination')}
                className={`shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  pickingEndpoint === 'destination'
                    ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                    : 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                }`}
              >
                {pickingEndpoint === 'destination' ? 'Click map...' : 'Pick B'}
              </button>
            </div>
            <PlaceSearchInput
              placeholder="Search destination place..."
              ariaLabel="Search destination place"
              biasCenter={origin ?? currentTarget}
              onSelectPlace={onSetDestination}
            />
          </div>

          {/* Pinned Place & Current Coordinate Quick-Picks */}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
              Set {quickPickTarget === 'origin' ? 'A' : 'B'}:
            </span>
            <button
              type="button"
              onClick={() =>
                assignQuickPlace({
                  lat: currentTarget.lat,
                  lon: currentTarget.lon,
                  label: 'Queried Point',
                })
              }
              className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#18181B] px-2 py-0.5 text-[11px] text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA]"
            >
              <MapPin aria-hidden="true" className="h-3 w-3 text-[#A1A1AA]" />
              <span>Current Spot</span>
            </button>
            {pinnedPlaces.map((place) => (
              <button
                key={place.id}
                type="button"
                onClick={() =>
                  assignQuickPlace({
                    lat: place.lat,
                    lon: place.lon,
                    label: place.label,
                  })
                }
                className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#18181B] px-2 py-0.5 text-[11px] text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA]"
              >
                <MapPin aria-hidden="true" className="h-3 w-3 text-[#A1A1AA]" />
                <span>{place.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Status: Loading / Error / Empty */}
        {loading && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-[#18181B] px-3.5 py-2.5 text-xs text-[#A1A1AA]"
          >
            <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin text-[#A1A1AA]" />
            <span>Evaluating corridor alternatives and PM2.5 exposure...</span>
          </div>
        )}

        {error && !loading && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-rose-500/20 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
        )}

        {!origin ? (
          <div className="rounded-lg border border-white/[0.08] bg-[#18181B]/60 px-3.5 py-3 text-xs text-[#A1A1AA]">
            Search a place for Origin (A), click{' '}
            <span className="font-semibold text-[#FAFAFA]">Current Spot</span>, or
            use <span className="font-semibold text-[#FAFAFA]">Pick A</span> on the
            map first.
          </div>
        ) : !destination ? (
          <div className="rounded-lg border border-white/[0.08] bg-[#18181B]/60 px-3.5 py-3 text-xs text-[#A1A1AA]">
            Search a place, choose a pin above, or select{' '}
            <span className="font-semibold text-[#FAFAFA]">Pick B</span> within 25
            km on the map to compare fastest vs. cleanest exposure.
          </div>
        ) : null}

        {/* Comparison Summary Banner */}
        {routeData && !loading && (
          <>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-400">
              <div className="flex items-center gap-2">
                <Sparkles aria-hidden="true" className="h-4 w-4 shrink-0 text-emerald-400" />
                {!routeData.alternatives_available ? (
                  <span>
                    1 route returned by OpenStreetMap router (fewer alternatives available here)
                  </span>
                ) : routeData.fastest_route_id === routeData.cleanest_route_id ? (
                  <span className="font-medium">
                    Fastest route is also cleanest • 0 min detour
                  </span>
                ) : (
                  <span className="font-medium tabular-nums">
                    Cleanest route: +{formatMinutesCompact(routeData.extra_duration_min)} min
                    {' • '}
                    {Math.round(routeData.dose_reduction_pct)}% less inhaled PM2.5
                  </span>
                )}
              </div>
            </div>

            {/* Route Cards */}
            <div className="space-y-2.5">
              {routeData.routes.map((route, idx) => {
                const selected = route.id === selectedRouteId
                const showGoogleMapsHandoff =
                  !isSimulatedFallback &&
                  routeData.source_type !== 'simulated' &&
                  route.source_type !== 'simulated' &&
                  (selected || (selectedRouteId == null && route.is_cleanest))
                const googleMapsUrl = showGoogleMapsHandoff
                  ? buildGoogleMapsDirectionsUrl(routeData, route, travelMode)
                  : null
                const dosePctClamped = Math.min(100, Math.max(0, route.who_daily_dose_pct))
                const barColor = getDoseBarColor(route.who_daily_dose_pct)
                const cardBorder = selected
                  ? route.is_cleanest
                    ? 'border-emerald-500/30 bg-emerald-500/10'
                    : 'border-amber-500/30 bg-amber-500/10'
                  : 'border-white/[0.08] bg-[#18181B] hover:border-white/[0.14] hover:bg-white/[0.06]'

                return (
                  <div
                    key={route.id}
                    className={`rounded-lg border transition-colors ${cardBorder}`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectRoute(route.id)}
                      aria-pressed={selected}
                      className="w-full p-3.5 text-left"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-[#FAFAFA]">
                            {routeCardTitle(route, idx)}
                          </span>
                          {route.is_cleanest && (
                            <span className="rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                              Cleanest
                            </span>
                          )}
                          {route.is_fastest && (
                            <span className="rounded-md border border-amber-500/20 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
                              Fastest
                            </span>
                          )}
                        </div>

                        <div className="shrink-0 text-xs font-semibold text-[#FAFAFA] tabular-nums">
                          {formatMinutesCompact(route.duration_min)} min ·{' '}
                          {route.distance_km.toFixed(1)} km
                        </div>
                      </div>

                      <div className="mt-2.5 grid grid-cols-3 gap-2 border-t border-white/[0.08] pt-2.5 text-xs tabular-nums">
                        <div>
                          <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                            Avg PM2.5
                          </div>
                          <div className="mt-0.5 font-semibold text-[#FAFAFA]">
                            {route.avg_pm25_ug_m3.toFixed(1)}{' '}
                            <span className="text-[11px] font-normal text-[#71717A]">
                              µg/m³
                            </span>
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                            Peak PM2.5
                          </div>
                          <div className="mt-0.5 font-semibold text-[#FAFAFA]">
                            {route.peak_pm25_ug_m3.toFixed(1)}{' '}
                            <span className="text-[11px] font-normal text-[#71717A]">
                              µg/m³
                            </span>
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] uppercase tracking-wider text-[#71717A]">
                            Inhaled
                          </div>
                          <div className="mt-0.5 font-semibold text-[#FAFAFA]">
                            {route.inhaled_ug_pm25.toFixed(1)}{' '}
                            <span className="text-[11px] font-normal text-[#71717A]">
                              µg
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="mt-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                          <span
                            className="text-[#71717A]"
                            title="Modeled 24h Reference (300 µg; WHO 15 µg/m³ × assumed 20 m³/day)"
                          >
                            Modeled 24h Ref (300 µg; WHO 15 µg/m³ × assumed 20 m³/d)
                          </span>
                          <span className="shrink-0 font-semibold text-[#FAFAFA]">
                            {route.who_daily_dose_pct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${barColor}`}
                            style={{ width: `${dosePctClamped}%` }}
                          />
                        </div>
                      </div>
                    </button>

                    {googleMapsUrl && (
                      <div className="border-t border-white/[0.06] px-3.5 py-2.5">
                        <a
                          href={googleMapsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#18181B] px-3 py-1.5 text-xs font-medium text-[#FAFAFA] transition-colors hover:border-white/[0.14] hover:bg-white/[0.06]"
                        >
                          <Navigation aria-hidden="true" className="h-3.5 w-3.5 text-[#A1A1AA]" />
                          <span>Open in Google Maps</span>
                          <ExternalLink aria-hidden="true" className="h-3 w-3 text-[#71717A]" />
                        </a>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>

      {/* Footer Attribution */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] px-5 py-2.5 text-[11px] text-[#71717A]">
        <span>
          Ventilation:{' '}
          <span className="font-medium text-[#FAFAFA] tabular-nums">
            {travelMode === 'foot' ? '22 L/min' : '55 L/min'}
          </span>
        </span>
        <div className="flex flex-wrap items-center gap-2.5">
          <a
            href={routeData?.attribution_url ?? 'https://routing.openstreetmap.de'}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[#A1A1AA] underline decoration-white/25 underline-offset-2 transition-colors hover:text-[#FAFAFA]"
          >
            <span>OpenStreetMap / FOSSGIS</span>
            <ExternalLink aria-hidden="true" className="h-3 w-3" />
          </a>
          {routeData && !isSimulatedFallback && routeData.source_type !== 'simulated' && (
            <a
              href={routeData.map_fix_url ?? 'https://www.openstreetmap.org/fixthemap'}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[#A1A1AA] underline decoration-white/25 underline-offset-2 transition-colors hover:text-[#FAFAFA]"
            >
              <span>Fix map</span>
              <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </a>
          )}
        </div>
      </div>
    </aside>
  )
}
