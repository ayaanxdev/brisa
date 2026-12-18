<div align="center">

# Brisa

**Wind-aware hyperlocal air quality fusion, verified advisories, and clean-air routing at $0.**

<p>
  <a href=".github/workflows/secret-scan.yml"><img src="https://img.shields.io/github/actions/workflow/status/ayaanxdev/brisa/secret-scan.yml?style=flat-square&label=Secret%20Scan" alt="Secret Scan CI" /></a>
  <a href="backend/pyproject.toml"><img src="https://img.shields.io/badge/Python_3.14%2B-FastAPI-009688?style=flat-square" alt="Python 3.14+ and FastAPI" /></a>
  <a href="frontend/package.json"><img src="https://img.shields.io/badge/React_19-TypeScript-3178C6?style=flat-square" alt="React 19 and TypeScript" /></a>
  <a href="backend/tests"><img src="https://img.shields.io/badge/pytest-101_passed-10B981?style=flat-square" alt="pytest 101 passed" /></a>
</p>

<p>
  <a href="#quickstart">Quickstart</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#api">API</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#under-the-hood">Under the Hood</a>
</p>

<br />

<img src="docs/assets/hero-clean-route.png" alt="Brisa Bengaluru Clean-Air Corridor view on dark MapLibre map" width="100%" />

<sub>Live Clean-Air Corridor comparison in Bengaluru scoring OpenStreetMap / FOSSGIS routes by sampled PM2.5 inhalation.</sub>

</div>

---

Most air-quality apps read one nearby station and stop, hiding stale monitors, downwind bias, and sensor spikes while serving unverified AI text. Brisa fuses fresh stations along the wind vector, maps upwind fire plumes, verifies every number in multilingual guidance, and compares street routes by inhaled PM2.5.

## Typical AQI Apps vs. Brisa

| Capability | Typical AQI Apps | Brisa |
|---|---|---|
| **Spatial fusion** | Nearest station with no age check or spike guard | Wind-aware IDW weighted inside `±60°` upwind wedge; rejects `> 6h` stale sensors and `> 3× median + 25 µg/m³` spikes |
| **Dual grading** | Single local or US AQI scale | Simultaneous **US EPA 2024** + **India NAQI**, GRAP stage estimate, 6-pollutant grid, and cleanest 2-hour walk window |
| **Fire plume attribution** | No fire layer or bare map pins | **NASA FIRMS VIIRS** hotspots within 50 km with downwind smoke cones, FRP (MW), and `±60°` upwind flags |
| **Multilingual advisories** | Unchecked LLM text or static strings | **Verified Multilingual Advisory Engine** (`en`, `hi`, `hinglish`, `kn`) backed by Deterministic FactGraph Verification |
| **Global clean-air routing** | Time and distance only | **OSRM / FOSSGIS** walk & bike corridors, Photon global place search, modeled PM2.5 inhalation, and Google Maps handoff |
| **Hosting footprint** | External cache cluster + ORM | `$0` local-first standard-library **`sqlite3` WAL** cache + `asyncio` singleflight coalescing (zero Redis, zero ORM) |

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/biomass-plume.png" alt="Brisa Patiala Biomass Plume view with upwind NASA FIRMS smoke cones" width="100%" />
      <br />
      <sub><b>Biomass Plume Attribution:</b> Patiala scenario displaying upwind FIRMS cones, station weights, and outlier exclusion.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/exposure-haze-lab.png" alt="Brisa Kochi Exposure and Haze Lab plotting Mie visibility and indoor PM2.5 decay" width="100%" />
      <br />
      <sub><b>Exposure &amp; Haze Lab:</b> Kochi view computing Mie optical visual range, alveolar dose, and 4-hour indoor decay curves.</sub>
    </td>
  </tr>
</table>

---

<a id="architecture"></a>

## System Architecture

<p align="center">
  <img src="docs/architecture.svg" alt="Brisa data pipeline from external APIs into SQLite WAL cache, FastAPI services, and MapLibre React UI" width="100%" />
</p>

External weather, ground-sensor, fire, routing, and geocoding feeds flow through standard-library `sqlite3` WAL caching and `asyncio` singleflight coalescing into FastAPI + matte-obsidian Scalar Docs (`/docs`) and the MapLibre spatial workbench.

---

<a id="quickstart"></a>

## Quickstart

Requires Python `3.14+` with [`uv`](https://docs.astral.sh/uv/) and Node.js `20+`. Always invoke backend commands through `uv run python -m ...` so Windows Application Control policies do not block script shims in `.venv\Scripts\`.

The **Atmospheric Stress-Test Lab** (`Extreme Peak`, `Thermal Inversion`, `Biomass Plume`, `Monsoon Washout`) and **API & Eval Lab** run completely offline with zero API keys.

### Run Locally

```bash
# Terminal 1 — Backend API & Scalar /docs
cd backend
uv sync
uv run python -m uvicorn app.main:app --reload --port 8000

# Terminal 2 — Frontend spatial workbench (proxies /api/* to 127.0.0.1:8000)
cd frontend
npm install
npm run dev
```

Open `http://127.0.0.1:5173/` for the map workbench and `http://127.0.0.1:8000/docs` for the matte-obsidian Scalar API portal.

### Environment Variables (Optional)

All defaults live in [`backend/app/config.py`](backend/app/config.py). Create `.env` at the repository root only for live OpenAQ, NASA FIRMS, or LLM requests:

| Variable | Default | Role |
|---|---|---|
| `OPENAQ_API_KEY` | `""` | OpenAQ v3 API key for live ground-monitor PM2.5 readings |
| `NASA_FIRMS_MAP_KEY` | `""` | NASA FIRMS VIIRS CSV area key for 50 km thermal detections |
| `GEMINI_API_KEY` | `""` | Primary LLM key for verified multilingual advisories (falls back offline if unset) |
| `NVIDIA_API_KEY` | `""` | Secondary failover LLM provider key |
| `DATABASE_URL` | `sqlite:///.../data/brisa.db` | SQLite file path (supports `sqlite:///:memory:`) |
| `CORS_ORIGINS` | `http://localhost:5173,...` | Allowed browser origins (comma-separated or JSON list) |
| `OSRM_ALTERNATIVES_COUNT` | `2` | Extra route alternatives requested from FOSSGIS OSRM (`0–2`, max `3` total) |
| `OSRM_MIN_INTERVAL_SECONDS` | `1.0` | Minimum delay between outbound OSRM routing calls |
| `GEOCODE_BASE_URL` | `https://photon.komoot.io/api/` | Upstream OpenStreetMap Photon geocoder URL |
| `GEOCODE_RATE_LIMIT_REQUESTS` | `30` | Max `/api/v1/geocode` calls per IP per `60s` window |
| `ADVISORY_RATE_LIMIT_REQUESTS` | `20` | Max `/api/v1/air/advisory` calls per IP per `60s` window |
| `LLM_HOURLY_MAX_CALLS` | `60` | Global hourly LLM cap before deterministic templates take over |

Deployment manifests for single-container hosting and static frontend delivery are checked into [`render.yaml`](render.yaml), [`backend/Dockerfile`](backend/Dockerfile), and [`frontend/vercel.json`](frontend/vercel.json).

---

<a id="api"></a>

## API Overview & Live Sample

| Method & Path | Purpose | Cache Policy |
|---|---|---|
| `GET /api/v1/health` | Service health check | `no-store` |
| `GET /api/v1/air/current` | Fused PM2.5, uncertainty, dual AQI, 48h trend, cleanest 2h walk window, 6 pollutants, FIRMS summary | `max-age=60, s-maxage=300` |
| `GET /api/v1/hotspots` | NASA FIRMS active thermal hotspots within `radius_km` sorted by distance | `max-age=60, s-maxage=300` |
| `POST /api/v1/air/advisory` | Verified Multilingual Advisory (`en`, `hi`, `hinglish`, `kn`) with FactGraph validation | `no-store` |
| `GET /api/v1/routes/compare` | Fastest vs. cleanest walk/bike corridor comparison with sampled PM2.5 inhalation | `max-age=60, s-maxage=300` |
| `GET /api/v1/geocode` | Global OpenStreetMap Photon place search (`q`, bias `lat`/`lon`, `limit <= 5`) | `max-age=300, s-maxage=1800` |
| `GET /docs` | Interactive matte-obsidian Scalar OpenAPI portal | — |

```bash
curl "http://127.0.0.1:8000/api/v1/air/current?lat=12.9716&lon=77.5946"
```

```json
{
  "coordinates": { "lat": 12.9716, "lon": 77.5946 },
  "source_type": "live_fused",
  "cache_hit": false,
  "pm25_ug_m3": 34.2,
  "pm25_uncertainty_ug_m3": 5.4,
  "pm10_ug_m3": 58.6,
  "pollutants": { "pm25_ug_m3": 34.2, "pm10_ug_m3": 58.6, "o3_ug_m3": 42.1, "no2_ug_m3": 24.8, "so2_ug_m3": 7.1, "co_mg_m3": 0.62 },
  "cleanest_window_24h": { "start_time": "2026-12-18T00:00", "end_time": "2026-12-18T02:00", "avg_pm25_ug_m3": 26.4, "hours_ahead": 6 },
  "wind": { "speed_ms": 3.4, "from_deg": 115.0, "temperature_c": 22.8 },
  "aqi": { "india_naqi": 57, "india_category": "Satisfactory", "india_prominent_pollutant": "PM2.5", "india_official_compliant": false, "estimated_grap_stage": "None", "us_epa_aqi": 97, "us_epa_category": "Moderate" },
  "provenance": { "used_stations": [{ "station_name": "BTM Layout", "distance_km": 4.2, "weight_share": 0.48 }], "excluded_stations": [], "spike_rejections": [] },
  "thermal_hotspots": { "count_50km": 0, "upwind_count": 0, "nearest_km": null, "max_frp_mw": null }
}
```

---

<a id="benchmarks"></a>

## Verified Benchmarks & Reliability

All numbers below come directly from the offline evaluation report ([`backend/app/evals/latest_eval_summary.json`](backend/app/evals/latest_eval_summary.json)) and `uv run python -m pytest -q`:

| Verification Suite | Measured Result | Coverage & Protection |
|---|---|---|
| **Automated Test Suite (`pytest`)** | **101 / 101 passed** | Fusion math, EPA/NAQI rules, SQLite WAL init/pruning, OpenAQ/FIRMS resilience, routing, geocoding, rate limits |
| **Multilingual Offline Benchmark** | **25 / 25 passed** | English (`7/7`), Hindi (`6/6`), Hinglish (`6/6`), Kannada (`6/6`) |
| **Grounded Slot Verification** | **100.0% (`10 / 10`)** | Every number in generated guidance matches the typed FactGraph without false rejections |
| **Adversarial Trap Catch Rate** | **100.0% (`15 / 15`)** | Catches swapped metrics (`5/5`), hallucinated pollutants (`4/4`), regional contradictions (`4/4`), false live claims (`4/4`) |
| **Deterministic Fallback & Verifier Speed** | **`0.174` ms p50 / `0.232` ms mean / `0.578` ms max** | Instant offline template fallback whenever LLM keys are empty or rate-limited (`429` triggers `300s` cooldown) |

---

<a id="under-the-hood"></a>

## Under the Hood

<details>
<summary><strong>Wind-Aware Spatial Fusion &amp; Outlier Rejection (<code>backend/app/core/fusion.py</code>)</strong></summary>

1. Excludes any station reading older than `6.0` hours (`stale_or_invalid`) or carrying non-finite/negative values; live endpoints never return synthetic station values (`GEMINI.md`).
2. When 3 or more fresh stations exist within 25 km, rejects single-station spikes exceeding `3×` the local median and differing by more than `25 µg/m³` (`exceeds_3x_median_and_25_ug_m3`).
3. Weights surviving monitors with `base_w = 1 / (d + 0.5)²` and applies an upwind factor `1 + 0.6 · max(0, cos(Δθ)) · min(1, v / 5)` for stations aligned inside the incoming wind vector (`±60°` displayed visually on the map).
4. Derives uncertainty from weighted station variance plus nearest-station distance penalty (`1.5 * (nearest_km / 10) + 2.0`), falling back honestly to Open-Meteo `regional_estimate` when zero valid sensors exist.

</details>

<details>
<summary><strong>Mie-Scattering Haze &amp; Modeled 24h PM2.5 Inhalation Physics (<code>frontend/src/lib/exposurePhysics.ts</code>)</strong></summary>

- **Optical Extinction:** Combines sea-level Rayleigh scattering (`0.013 km⁻¹`) with fine PM2.5 (`0.0042 km⁻¹/(µg/m³)`) and coarse fraction (`0.0006 km⁻¹/(µg/m³)`), computing Koschmieder visual range (`3.912 / b_ext` km) and Beer-Lambert contrast transmittance `exp(-b_ext · d)`.
- **Respiratory Dose:** Estimates cumulative inhaled PM2.5 over `15–240 min` using activity ventilation (`7.5` rest, `22.0` walk, `55.0 L/min` run/cycle), mask filtration (`0%` none, `50%` surgical, `95%` N95), and deposition fraction (`0.38 / 0.44 / 0.50`).
- **Modeled 24h Reference (`300 µg`):** Percentage gauges express inhaled dose relative to a **Modeled 24h Reference (`300 µg`; WHO `15 µg/m³` × assumed `20 m³/day` respiratory volume)** for relative comparison only, not a clinical exposure limit.
- **Indoor Decay:** Models 4-hour concentration decay across `45 m³` room volume with surface deposition (`0.2 ACH`), window leakage (`0.45 ACH @ 0.72` closed vs `3.2 ACH @ 0.96` open), and purifier CADR (`0 / 160 / 380 m³/h`).

</details>

<details>
<summary><strong>Global Clean-Air Corridor Routing &amp; Google Maps Handoff (<code>osrm.py</code> + <code>geocode.py</code> + <code>routes.py</code>)</strong></summary>

- **Global Autocomplete (`GET /api/v1/geocode`):** Proxies OpenStreetMap [Photon](https://photon.komoot.io/) with `350ms` debounced frontend search, optional map-center bias, strict coordinate validation, `4s` timeout, and `24h` SQLite WAL caching (`geocode_cache`).
- **Corridor Scoring (`GET /api/v1/routes/compare`):** Queries up to 3 walking (`22 L/min`) or cycling (`55 L/min`) alternatives from [OpenStreetMap / FOSSGIS](https://routing.openstreetmap.de) (capped at `25 km` straight-line), throttled to `1 req/s` across `--workers 1` (`backend/Dockerfile`), cached at exact 5-decimal coordinates (`30 min` TTL).
- **Bounded Upstream Budget:** Samples 3–5 points per corridor with antimeridian-safe interpolation and prioritizes unique corridor endpoints and divergent midpoints within a hard cap of `4` uncached Open-Meteo lookups per comparison.
- **Google Maps GPS Handoff:** Live comparisons provide a one-click **Open in Google Maps** link sampling up to 3 evenly spaced interior waypoints along the chosen corridor (`travelmode=walking|bicycling`). Routing cards always expose FOSSGIS attribution and the [OpenStreetMap Fix the Map](https://www.openstreetmap.org/fixthemap) link.

</details>

<details>
<summary><strong>$0 Scalability &amp; Security Guardrails (<code>db.py</code> + <code>singleflight.py</code> + <code>ratelimit.py</code> + <code>main.py</code>)</strong></summary>

- **SQLite WAL + Expired-Row Pruning:** Enables `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, and `busy_timeout=5000` across 6 TTL tables (`open_meteo_snapshots`, `openaq_station_cache`, `firms_hotspot_cache`, `advisory_cache`, `osrm_cache`, `geocode_cache`), pruning expired rows on writes.
- **Grid Bucketing & Singleflight Coalescing:** Snaps spatial air/fire lookups to `~1.1 km` (`0.01°`) grid cells and deduplicates concurrent cache misses with cancellation-safe `singleflight.do(...)`.
- **Rate Limits & Abuse Guards:** Enforces bounded in-memory sliding-window per-IP limits on `/api/v1/air/advisory` (`20/60s`) and `/api/v1/geocode` (`30/60s`), `32 KB` POST body limit (`HTTP 413`), global hourly LLM quota (`60/hr`) with `300s` 429 cooldown, traceback-free error handlers, `Cache-Control` CDN headers, and verified-only TruffleHog scanning in [`.github/workflows/secret-scan.yml`](.github/workflows/secret-scan.yml).

</details>

---

## Stack, Layout & Contributing

```text
brisa/
├── backend/app/
│   ├── api/routes.py          # /health, /air/current, /hotspots, /air/advisory, /routes/compare, /geocode
│   ├── core/                  # Wind-aware IDW fusion, US EPA / India NAQI math, FactGraph verifier, rate limit, singleflight
│   ├── services/              # OpenAQ v3, Open-Meteo, NASA FIRMS, FOSSGIS OSRM, Photon geocode clients
│   ├── config.py & db.py      # Pydantic settings & stdlib sqlite3 WAL TTL persistence
│   └── main.py                # FastAPI app, 32 KB POST limit middleware, matte-obsidian Scalar /docs
├── frontend/src/
│   ├── components/            # BrisaMap, AirTelemetryPanel, CleanRoutePanel, ExposureSimulatorPanel, EvalLabDrawer
│   └── lib/                   # API client, Mie haze & lung-dose physics, pinnedPlaces storage, geometry helpers
├── docs/                      # architecture.svg + docs/assets/*.png captures
└── CONTRIBUTING.md            # Style baseline, ruff/pytest/tsc checks
```

Brisa deliberately runs on standard-library Python `sqlite3` in WAL mode instead of ORMs or Redis so contributors and small containers can serve real-time geospatial telemetry at `$0` infrastructure cost.

**Contributing:** Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`GEMINI.md`](GEMINI.md) before opening a PR (`uv run python -m ruff check .`, `uv run python -m pytest -v`, and `npm run build`). Good first contributions include adding verified regional advisory language packs beyond `en`/`hi`/`hinglish`/`kn`, adding offline Stress-Test Lab city presets in `frontend/src/data/samples.ts`, or adding service-worker offline caching for pinned coordinates.

**Acknowledgments & License:** Map data, walking/cycling routes, and global search are powered by [OpenStreetMap](https://www.openstreetmap.org/copyright), [FOSSGIS Routing](https://routing.openstreetmap.de) ([report map issues](https://www.openstreetmap.org/fixthemap)), and [Photon](https://photon.komoot.io/). Environmental data sources include [OpenAQ v3](https://openaq.org/), [Open-Meteo](https://open-meteo.com/), and [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/). No `LICENSE` file is checked into the repository root yet.
