# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Air-quality engineers, environmental analysts, and researchers (inferred from brief and codebase) inspecting hyper-local PM2.5 estimates, station fusion math, and upwind thermal plume risk across Indian cities (starting with Bengaluru and Delhi) or arbitrary queried map coordinates.

## Product Purpose

Brisa is a spatial air-quality telemetry and fusion-provenance workbench. It combines Open-Meteo meteorology and regional baseline air quality, OpenAQ ground stations (excluding readings older than 6 hours and `3x`-median spike outliers, with wind-aware inverse-distance weighting), CPCB India NAQI / GRAP stage plus US EPA 2024 AQI, and NASA FIRMS thermal hotspots into one verifiable map interface.

## Positioning

Instead of hiding air-quality estimates behind opaque numbers or generic card grids, Brisa visually proves its backend math directly on the map: station-to-target weight lines, `UPWIND` (`±60°`) badges, crossed-out stale/spike exclusions, and downwind NASA FIRMS smoke cones, paired with a collapsible API & Eval Lab for inspecting live responses and latency.

## Operating Context

Connects to the local FastAPI backend at `http://127.0.0.1:8000/api/v1` (proxied via Vite `/api` in dev and preview), with automatic Sample Fallback when the backend is offline and an **API & Eval Lab** drawer showing live endpoint JSON, `cache_hit`, and round-trip latency in milliseconds.

## Capabilities and Constraints

- `backend/` must remain untouched; `GEMINI.md` rules apply (never return synthetic numbers on live endpoints; exclude station readings older than 6 hours).
- Full-bleed dark MapLibre GL JS map using `https://tiles.openfreemap.org/styles/dark` with a clean dark graticule fallback when unreachable.
- Default center on Bengaluru (`12.9716, 77.5946`), quick-jump to Delhi (`28.6139, 77.2090`), and click-on-map coordinate querying.
- Translucent floating glass spatial UI; no boxed card grids; no emoji faces/icons (`lucide-react` icons only); `tabular-nums` typography.
- Build compatibility: `frontend/package.json` uses `@rollup/wasm-node` override for Windows Application Control environments.

## Brand Commitments

- **Name:** Brisa
- **Visual World:** Apple Weather / AirVisual Pro inspired dark spatial interface with floating translucent glass panels.
- **Iconography:** `lucide-react` vector stroke icons only; zero emoji faces or glyphs.

## Evidence on Hand

- Backend API & fusion engine: `backend/app/api/routes.py`, `backend/app/core/fusion.py`, `backend/app/core/aqi.py`, `backend/app/services/firms.py`, `backend/app/services/openaq.py`, `backend/app/services/open_meteo.py`.
- Deterministic Sample Fallback datasets for Bengaluru and Delhi in `frontend/src/data/samples.ts` (explicitly badged as Sample Fallback, never presented as live backend data).

## Product Principles

- **Verifiable Math:** Every fused PM2.5 value traces back to visible station weights, distance/age provenance, exclusions, and wind direction.
- **Honest Provenance:** Live endpoints and Sample Fallback are always visually separated; stale (`>6h`) and spike-rejected stations stay crossed out.
- **Spatial Restraint:** The map and atmospheric overlays lead; floating glass panels stay compact, legible, and free of boxed-grid clutter.
- **Graceful Degradation:** Unreachable map tiles or an offline backend fall back cleanly without breaking map interaction or evaluation workflows.
