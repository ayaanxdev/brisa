<div align="center">

# Brisa

**Wind-aware air quality fusion, plume attribution, and lower-exposure route comparison for walkers and cyclists.**

<p>
  <img src="https://img.shields.io/badge/version-1.5.0-FAFAFA?style=flat-square&labelColor=18181B" alt="Version 1.5.0" />
  <a href="backend/pyproject.toml"><img src="https://img.shields.io/badge/FastAPI-Python_3.14%2B-009688?style=flat-square" alt="FastAPI and Python 3.14+" /></a>
  <a href="frontend/package.json"><img src="https://img.shields.io/badge/React_19-TypeScript-3178C6?style=flat-square" alt="React 19 and TypeScript" /></a>
  <a href="frontend/package.json"><img src="https://img.shields.io/badge/MapLibre_GL-Tailwind_v4-38BDF8?style=flat-square" alt="MapLibre GL and Tailwind v4" /></a>
  <a href=".github/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/ayaanxdev/brisa/ci.yml?style=flat-square&label=CI" alt="CI status" /></a>
  <a href=".github/workflows/secret-scan.yml"><img src="https://img.shields.io/github/actions/workflow/status/ayaanxdev/brisa/secret-scan.yml?style=flat-square&label=Secret%20Scan" alt="Secret Scan status" /></a>
</p>

<p>
  <a href="#live-demo">Live Demo (Vercel — configure URL)</a> ·
  <a href="#api-health">API Health (Render — configure URL)</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture--tech-stack">Architecture</a> ·
  <a href="#deployment--testing">Deployment</a>
</p>

<br />

<img src="docs/assets/hero-clean-route.png" alt="Brisa Clean-Air Corridor view on dark MapLibre map in Bengaluru" width="100%" />

<sub>Clean Route comparison in Bengaluru scoring OpenStreetMap / FOSSGIS corridors by sampled PM2.5 inhalation.</sub>

</div>

---

## Why Brisa

Standard navigation apps optimize for minutes and kilometers, not what you breathe along the way. Most air-quality apps compound the problem by displaying a single nearest monitor—often stale, downwind, or spiking—alongside generic text advice.

Brisa closes that gap for **daily commuters, runners, cyclists, schools, and urban logistics teams**:

- **Trustworthy local readings:** Fuses fresh (`≤ 6h`) OpenAQ ground monitors along the incoming wind vector, rejects statistical spikes, and exposes every included, excluded, and rejected station with its coordinates.
- **Exposure-aware navigation:** Compares walking and cycling corridors by cumulative inhaled PM2.5 against a Modeled 24h Reference (`300 µg`; WHO `15 µg/m³` × assumed `20 m³/day`), with one-click handoff to Google Maps.
- **Zero-ops cost profile:** Runs on standard-library Python `sqlite3` in WAL mode with singleflight request coalescing—no Redis, Postgres, ORM, or login wall required.

---

## Key Features

- **Parallelized Air-Quality Fusion (`GET /api/v1/air/current`):** Fetches Open-Meteo, OpenAQ v3, and NASA FIRMS concurrently via `asyncio.gather(..., return_exceptions=True)`. Excludes readings older than `6h`, drops `> 3× median + 25 µg/m³` outliers, applies wind-aware inverse-distance weighting, and returns dual **India NAQI** + **US EPA 2024 AQI**, estimated GRAP stage, 6-pollutant snapshot, 48h PM2.5 trend, cleanest 2h walk window, and full station provenance (`lat`, `lon`, weight share, rejection reason).
- **Clean Route Comparison (`GET /api/v1/routes/compare`):** Scores up to 3 walking (`22 L/min`) or cycling (`55 L/min`) alternatives from FOSSGIS OSRM (capped at `25 km`). Probes cached SQLite grid cells first, deduplicates remaining uncached cells, caps upstream lookups at `4` per comparison, resolves them concurrently, and includes OpenStreetMap attribution + Google Maps directions handoff.
- **Biomass & Thermal Plume Tracking (`GET /api/v1/hotspots`):** Shares the same default `days=2` SQLite cache key as `/api/v1/air/current` to display NASA FIRMS VIIRS detections within `50 km`, directional downwind smoke cones, FRP (MW), `±60°` upwind flags, and copyable attribution briefs.
- **Exposure & Haze Lab:** Client-side optical visibility and respiratory physics model (`frontend/src/lib/exposurePhysics.ts`) computing Mie visual range, alveolar PM2.5 dose across rest/walk/run and mask options, and 4-hour indoor decay curves across window and purifier settings.
- **Verified Multilingual Advisories (`POST /api/v1/air/advisory`):** Generates guidance in English, Hindi, Hinglish, and Kannada grounded in a typed `FactGraph` with deterministic template fallback when LLM keys are absent or rate-limited (`429` triggers a `300s` cooldown).
- **Shareable Deep Links:** Hydrates and validates `lat` (`-90..90`), `lon` (`-180..180`), `lang`, and optional replay `preset` from URL query parameters, keeping the URL in sync via `window.history.replaceState`.
- **Versioned SWR Fast-Paint Cache:** Stores the last valid live `air` + `hotspots` snapshot in `localStorage` (`brisa:swr:v1`, `128 KB` cap) with strict record validation on load so returning visitors render immediately while Render wakes up—without overriding explicit URL replay presets.
- **Pinned Places & Eval Lab:** Saves up to 4 zero-login pinned coordinates (`brisa.pinned_places.v1`) with a 4-second Undo toast and limit notice. The **API & Eval Lab** drawer exposes live endpoint latency/cache badges, raw JSON payloads, offline Stress-Test Lab presets (`Extreme Peak`, `Thermal Inversion`, `Biomass Plume`, `Monsoon Washout`), and the ClaimGuard benchmark (`GET /api/v1/evals/claimguard`).

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/biomass-plume.png" alt="Brisa Patiala Biomass Plume view with upwind NASA FIRMS smoke cones" width="100%" />
      <br />
      <sub><b>Biomass Plume Tracking:</b> Patiala replay showing upwind FIRMS cones, station weights, and outlier exclusion.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/exposure-haze-lab.png" alt="Brisa Kochi Exposure and Haze Lab plotting Mie visibility and indoor PM2.5 decay" width="100%" />
      <br />
      <sub><b>Exposure &amp; Haze Lab:</b> Kochi view computing Mie visual range, inhaled dose, and 4-hour indoor PM2.5 decay.</sub>
    </td>
  </tr>
</table>

---

## Architecture & Tech Stack

<p align="center">
  <img src="docs/architecture.svg" alt="Brisa architecture diagram showing external APIs, SQLite WAL cache, FastAPI backend, and MapLibre React frontend" width="100%" />
</p>

| Layer | Technologies & Key Modules |
|---|---|
| **Backend** | Python `>=3.14` via [`uv`](https://docs.astral.sh/uv/) (`package = false`), **FastAPI**, **httpx**, **Pydantic Settings**, **Uvicorn**, **Scalar** OpenAPI portal (`/docs`) |
| **Persistence & Resilience** | Stdlib **`sqlite3` WAL** (`PRAGMA journal_mode=WAL` once in `init_db()`, `busy_timeout=5000`, `synchronous=NORMAL`, 6 TTL cache tables with write-time pruning), `0.01°` grid bucketing, cancellation-safe `singleflight` coalescing, bounded per-IP sliding-window rate limits (rightmost untrusted `X-Forwarded-For` hop), `32 KB` POST body limit, quiet 500 JSON responses |
| **Upstream Data** | [Open-Meteo](https://open-meteo.com/) (weather & air quality), [OpenAQ v3](https://openaq.org/) (ground PM2.5 stations), [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/) (VIIRS active fires), [OSRM / FOSSGIS](https://routing.openstreetmap.de) (foot/bike routing), [Photon](https://photon.komoot.io/) (place autocomplete) |
| **Frontend** | **React 19**, **TypeScript 5.7**, **Vite 6**, **Tailwind CSS v4**, **MapLibre GL JS 5**, **Recharts**, **Lucide React** (dark obsidian spatial UI, system font stack, zero external font requests, zero `setInterval` polling) |
| **CI/CD & Hosting** | [`.github/workflows/ci.yml`](.github/workflows/ci.yml) (`ruff`, `pytest`, `npm ci && npm run build`), [`.github/workflows/secret-scan.yml`](.github/workflows/secret-scan.yml) (TruffleHog verified-only scan), [`render.yaml`](render.yaml) (Docker backend), [`frontend/vercel.json`](frontend/vercel.json) (static SPA with security headers) |

### API Endpoints

| Method & Path | Purpose | Rate Limit (default) |
|---|---|---|
| `GET /api/v1/health` | Service health (`status`, `service`, `version`, `phase`) | — |
| `GET /api/v1/air/current` | Fused PM2.5, uncertainty, dual AQI, 48h trend, cleanest window, 6 pollutants, FIRMS summary, station provenance | `60 / 60s` |
| `GET /api/v1/hotspots` | NASA FIRMS active thermal detections within `radius_km` (`days=2` default) | `60 / 60s` |
| `POST /api/v1/air/advisory` | Verified multilingual advisory (`en`, `hi`, `hinglish`, `kn`) with offline FactGraph fallback | `20 / 60s` |
| `GET /api/v1/routes/compare` | Fastest vs. cleanest walk/bike corridor comparison with sampled PM2.5 inhalation | `20 / 60s` |
| `GET /api/v1/geocode` | Global Photon place search (`q`, optional `lat`/`lon` bias, `limit <= 5`) | `30 / 60s` |
| `GET /api/v1/evals/claimguard` | Serves offline ClaimGuard summary from `backend/app/evals/latest_eval_summary.json` | — |
| `GET /docs` | Interactive matte-obsidian Scalar API reference | — |

<a id="live-demo"></a>
<a id="api-health"></a>

> **Hosted links:** Replace the placeholder anchors above once your Render backend and Vercel frontend URLs are live (e.g., `https://<your-vercel-app>.vercel.app` and `https://<your-render-service>.onrender.com/api/v1/health`).

---

## Quick Start

Requires **Python `3.14+`** with [`uv`](https://docs.astral.sh/uv/) and **Node.js `20+`** (CI uses Node `22`). Run backend commands via `uv run python -m ...` so script shims aren't blocked by OS execution policies.

```bash
# Terminal 1 — Backend API & Scalar /docs (http://127.0.0.1:8000)
cd backend
uv sync
uv run python -m uvicorn app.main:app --reload

# Terminal 2 — Frontend workbench (http://127.0.0.1:5173, proxies /api/* to 127.0.0.1:8000)
cd frontend
npm install
npm run dev
```

No API keys are required to run locally: Open-Meteo, OSRM, Photon, offline Stress-Test Lab presets, and deterministic multilingual advisories work out of the box.

### Environment Variables

Verified directly against [`backend/app/config.py`](backend/app/config.py) and [`frontend/src/lib/api.ts`](frontend/src/lib/api.ts). Place backend variables in `.env` at the repository root (never commit real keys).

#### Backend (`backend/app/config.py`)

| Variable | Default | Purpose |
|---|---|---|
| `OPENAQ_API_KEY` | `""` | OpenAQ v3 API key for live ground-monitor PM2.5 stations |
| `NASA_FIRMS_MAP_KEY` | `""` | NASA FIRMS VIIRS CSV area key for active thermal detections |
| `GEMINI_API_KEY` | `""` | Primary LLM key for verified multilingual advisories |
| `NVIDIA_API_KEY` | `""` | Secondary failover LLM key for multilingual advisories |
| `CLAIMGUARD_TIMEOUT_SECONDS` | `8.0` | Outbound LLM advisory verification request timeout (`> 0`) |
| `DATABASE_URL` | `sqlite:///.../data/brisa.db` | SQLite database path (only `sqlite:///` supported; accepts `:memory:`) |
| `REFRESH_INTERVAL_MINUTES` | `20` | Configured telemetry refresh interval |
| `STALE_STATION_MAX_HOURS` | `6.0` | Maximum station reading age before exclusion |
| `CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173` | Allowed browser origins (comma-separated or JSON array) |
| `TRUST_PROXY_HEADERS` | `true` | Honor `X-Forwarded-For` behind reverse proxies |
| `TRUSTED_PROXY_HOPS` | `1` | Proxy hop count used to pick the rightmost untrusted client IP |
| `AIR_RATE_LIMIT_REQUESTS` | `60` | Max `/api/v1/air/current` requests per IP per window |
| `AIR_RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size (seconds) for `/api/v1/air/current` rate limit |
| `HOTSPOTS_RATE_LIMIT_REQUESTS` | `60` | Max `/api/v1/hotspots` requests per IP per window |
| `HOTSPOTS_RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size (seconds) for `/api/v1/hotspots` rate limit |
| `ROUTES_RATE_LIMIT_REQUESTS` | `20` | Max `/api/v1/routes/compare` requests per IP per window |
| `ROUTES_RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size (seconds) for `/api/v1/routes/compare` rate limit |
| `ADVISORY_RATE_LIMIT_REQUESTS` | `20` | Max `/api/v1/air/advisory` requests per IP per window |
| `ADVISORY_RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size (seconds) for `/api/v1/air/advisory` rate limit |
| `RATE_LIMIT_MAX_TRACKED_IPS` | `4096` | Bounded in-memory IP bucket cap for sliding-window limiters |
| `LLM_COOLDOWN_SECONDS` | `300.0` | Cooldown duration after upstream LLM `429` / rate-limit errors |
| `LLM_HOURLY_MAX_CALLS` | `60` | Global hourly LLM cap before falling back to deterministic templates |
| `MAX_POST_BODY_BYTES` | `32768` | Max POST payload size (`HTTP 413` above `32 KB`) |
| `OSRM_FOOT_BASE_URL` | `https://routing.openstreetmap.de/routed-foot` | FOSSGIS pedestrian OSRM server |
| `OSRM_BIKE_BASE_URL` | `https://routing.openstreetmap.de/routed-bike` | FOSSGIS cycling OSRM server |
| `OSRM_USER_AGENT` | `BrisaAirQuality/1.5.0 (+https://github.com/ayaanxdev/brisa)` | Outbound `User-Agent` reused by OSRM and Photon requests |
| `OSRM_TIMEOUT_SECONDS` | `6.0` | Outbound OSRM request timeout (`> 0`) |
| `OSRM_MIN_INTERVAL_SECONDS` | `1.0` | Minimum interval between outbound OSRM calls (`>= 0`) |
| `OSRM_CACHE_MINUTES` | `30` | SQLite TTL for cached route comparisons |
| `OSRM_ALTERNATIVES_COUNT` | `2` | Extra route alternatives requested (`0–2`, max `3` total routes) |
| `GEOCODE_BASE_URL` | `https://photon.komoot.io/api/` | OpenStreetMap Photon geocoder endpoint |
| `GEOCODE_TIMEOUT_SECONDS` | `4.0` | Outbound Photon request timeout (`> 0`) |
| `GEOCODE_CACHE_MINUTES` | `1440` | SQLite TTL for cached place searches (`24h`) |
| `GEOCODE_RATE_LIMIT_REQUESTS` | `30` | Max `/api/v1/geocode` requests per IP per window |
| `GEOCODE_RATE_LIMIT_WINDOW_SECONDS` | `60` | Window size (seconds) for `/api/v1/geocode` rate limit |

#### Frontend (`frontend/src/lib/api.ts`)

| Variable | Default | Purpose |
|---|---|---|
| `VITE_API_BASE_URL` | `/api/v1` (proxied locally) | Full backend API base URL for deployed builds (e.g., `https://<service>.onrender.com/api/v1`). Public only—never put secrets in `VITE_*`. |

---

## Deployment & Testing

- **Backend (Render):** Blueprint in [`render.yaml`](render.yaml) builds [`backend/Dockerfile`](backend/Dockerfile) (`rootDir: backend`, `--workers 1 --proxy-headers`, health check `/api/v1/health`, writable `DATABASE_URL=sqlite:////tmp/brisa.db`, `TRUST_PROXY_HEADERS="true"`). Set `CORS_ORIGINS` and optional API keys in the Render dashboard.
- **Frontend (Vercel):** Deploy with Root Directory set to `frontend/` and `VITE_API_BASE_URL` pointing to your Render `/api/v1` URL. [`frontend/vercel.json`](frontend/vercel.json) handles SPA rewrites and security headers (`nosniff`, `DENY`, `strict-origin-when-cross-origin`).
- **Verification commands** (mirrored by [`.github/workflows/ci.yml`](.github/workflows/ci.yml)):

```bash
# Backend
cd backend
uv lock --check
uv run python -m ruff check .
uv run python -m pytest -q

# Frontend
cd frontend
npm run build
```

Offline ClaimGuard benchmark summary ([`backend/app/evals/latest_eval_summary.json`](backend/app/evals/latest_eval_summary.json)): `25 / 25` cases passed (`en`, `hi`, `hinglish`, `kn`), `100%` grounded slot verification (`10 / 10`), `100%` adversarial trap catch rate (`15 / 15`), `0.174 ms` p50 / `0.232 ms` mean verifier latency.

Latest local verification on `chore/pre-launch-hardening`: `ruff check .` passed, `pytest -q` passed (`105 passed`), and `frontend` `npm run build` passed.

---

## Medical Disclaimer & Contributing

**Disclaimer:** Brisa provides informational air-quality estimates, modeled inhalation comparisons, and automated advisories—**not medical advice**. The `300 µg` figure is a **Modeled 24h Reference (WHO `15 µg/m³` × assumed `20 m³/day`)** for relative comparison, not a clinical exposure limit. Always consult local health authorities or a qualified clinician if you have respiratory or cardiovascular conditions.

**Contributing:** See [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`GEMINI.md`](GEMINI.md) for engineering rules, offline test requirements, and the PR checklist.

**Data Attribution:** Map tiles, routes, and place search by [OpenStreetMap](https://www.openstreetmap.org/copyright), [FOSSGIS Routing](https://routing.openstreetmap.de) ([fix the map](https://www.openstreetmap.org/fixthemap)), and [Photon](https://photon.komoot.io/). Environmental feeds by [OpenAQ v3](https://openaq.org/), [Open-Meteo](https://open-meteo.com/), and [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/).
