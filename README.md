# Brisa — Spatial Air Quality Telemetry, Plume Provenance & ClaimGuard AI

![Brisa Architecture](docs/architecture.svg)

Brisa is a spatial air-quality intelligence and provenance workbench built with **FastAPI**, **React 19**, **MapLibre GL JS**, and **standard-library `sqlite3`**. Instead of surfacing an opaque single-number AQI from whichever monitoring station happens to be closest, Brisa traces every PM2.5 estimate back to wind-aligned ground station fusion, explicit stale/spike exclusions, upwind thermal fire plumes, and slot-verified multilingual health guidance.

---

## Why Wind-Aware Fusion Beats Nearest-Sensor AQI Apps

Consumer weather and AQI apps typically snap to the single nearest sensor—even when that sensor sits downwind, reads an unverified mechanical spike, or stopped reporting hours ago.

Brisa replaces nearest-sensor guessing with a transparent, verifiable fusion pipeline:

- **Strict Freshness Gate:** Ground readings from OpenAQ v3 older than **6 hours** are excluded (`stale_or_invalid`) and surfaced with crossed-out provenance rather than silently interpolated.
- **Spike Outlier Rejection:** Any station reading exceeding both `3×` the local median and `+25 µg/m³` above the median is quarantined (`exceeds_3x_median_and_25_ug_m3`) so sensor faults cannot distort neighborhood estimates.
- **Wind-Aware Inverse Distance Weighting (IDW):** Base distance decay `1 / (d + 0.5)²` is modulated by `1 + 0.6 · cos(Δθ) · min(1, v / 5)` for stations within an upwind `±60°` cone relative to 10 m Open-Meteo wind vectors, prioritizing air masses actually blowing toward the queried coordinate.
- **Honest Regional Fallback & Zero Synthetic Live Data:** When no valid ground stations exist within 25 km, Brisa explicitly labels the reading as a **Regional Estimate** (Open-Meteo CAMS) or **Unavailable**—never fabricating numbers on live endpoints.
- **Upwind Thermal Plume Attribution:** Queries NASA FIRMS VIIRS active fire hotspots within 50 km, computing distance, bearing, FRP (MW), and `±60°` upwind alignment.

---

## Core Architecture & Physical Models

### 1. Dual AQI Grading (`backend/app/core/aqi.py`)
Every reading is graded simultaneously under two regulatory standards:
- **US EPA AQI (2024 PM2.5 Revision):** Uses the updated `9.0 µg/m³` Good upper breakpoint (`0–50`) through Hazardous (`500` cap above `325.4 µg/m³`).
- **India NAQI (CPCB) & GRAP Stage:** Applies CPCB breakpoints across PM2.5, PM10, NO₂, O₃, SO₂, and CO, flags 3-pollutant official compliance (`india_official_compliant`), and estimates Delhi **GRAP Stage I–IV**.

### 2. Mie-Scattering Optics, Lung Dosimetry & Indoor Decay (`frontend/src/lib/exposurePhysics.ts`)
- **Mie Optical Visibility:** Computes atmospheric extinction (`b_ext` from Rayleigh + fine PM2.5 + coarse PM mass), Koschmieder meteorological visual range (`3.912 / b_ext` km), and Beer-Lambert horizon contrast transmittance `exp(-b_ext · d)` on an interactive 60 fps canvas comparing Live/Sample air against a `5 µg/m³` clear-air baseline.
- **Inhaled Alveolar Lung-Dose Calculator:** Integrates minute ventilation across activity levels (`Rest`, `Walk`, `Run/Cycle`), mask filtration efficiency (`None`, `Surgical`, `N95`), and exposure duration (`15 min – 4 h`) against the `300 µg/day` WHO 24h reference budget (`15 µg/m³ × 20 m³/day`).
- **4-Hour Single-Zone Indoor Mass-Balance Simulator:** Models indoor PM2.5 decay `dC_in/dt` over 240 minutes using building infiltration factor, window state (`Closed` / `Open`), and air purifier CADR (`Off` / `Eco` / `Turbo`), plotting time-to-`15 µg/m³` WHO threshold with mouse, touch, and keyboard timeline scrubbing.

---

## ClaimGuard Multilingual AI & Eval Benchmarks

ClaimGuard (`backend/app/core/claimguard.py`) generates localized health advisories in **English (`en`)**, **Hindi (`hi`)**, **Hinglish (`hinglish`)**, and **Kannada (`kn`)** grounded strictly in a typed `FactGraph` extracted from live telemetry.

- **Provider Resilience:** Supports optional **Gemini** (`gemini-2.5-flash`) with automatic **NVIDIA NIM** (`nvidia/nemotron-3.5-lightning-30b-a3b`) failover under an outer `asyncio.wait_for` timeout, and falls back to an offline, zero-key deterministic fact-graph generator when keys are absent or verification fails.
- **Multi-Layer Slot & Policy Verification:**
  - Parses prose claims (including leading decimals like `.5 m/s`) and structured slots without float-coercing integer counts.
  - Enforces **field- and unit-bound matching** (e.g., rejecting `142.3 mg/m³` or `2.8 metres per minute` while accepting `142.3 µg/m³` / `ug/m3`).
  - Blocks unsupported pollutant figures (`PM10`, `NO2`, `SO2`, `CO2`, `O3`) before or after concentration values.
  - Enforces severity-band consistency (rejecting `"excellent"` reassurance on `poor`/`severe` air quality) and deterministic regional-estimate provenance disclosure.

### Verified Offline Benchmark (`backend/app/evals/latest_eval_summary.json`)

| Metric | Verified Result |
|---|---|
| **Backend Test Suite (`pytest`)** | **59 / 59 passed** |
| **ClaimGuard Eval Cases (`claimguard_eval`)** | **25 / 25 passed** (`en`, `hi`, `hinglish`, `kn`) |
| **Slot-Verifier Pass Rate (Grounded)** | **100.0% (`10 / 10`)** |
| **Adversarial Catch Rate (Traps)** | **100.0% (`15 / 15`)** |
| **Verifier Latency (`p50` / `mean` / `max`)** | **`0.157 ms` / `0.194 ms` / `0.428 ms`** |

Categories evaluated: `grounded` (`8/8`), `swapped_number` (`5/5`), `hallucinated_pollutant` (`4/4`), `regional_contradiction` (`4/4`), and `unavailable_source` (`4/4`).

---

## Crisis Replay Presets & API Eval Lab

The built-in **API & Eval Lab** drawer lets reviewers switch between **Auto**, **Live API**, and **Sample Replay** modes, inspect raw `/api/v1/air/current` and `/api/v1/hotspots` JSON, monitor SQLite `cache_hit` status and round-trip latency, and launch four math-accurate Crisis Replay presets using the exact same IDW fusion and AQI equations:

1. **Post-Diwali Delhi GRAP-4** — `PM2.5 > 350 µg/m³`, EPA 500 cap, GRAP Stage IV, spike & stale exclusions.
2. **Bengaluru Traffic Inversion** — `PM2.5 ~115 µg/m³`, calm `0.9 m/s` inversion, industrial spike quarantine.
3. **Punjab Stubble Plume** — Strong `7.4 m/s` NW wind with upwind FIRMS thermal smoke plumes.
4. **Clean Monsoon** — Post-rain washout (`PM2.5 < 12 µg/m³`, Kochi coastal baseline).

---

## Local Setup & Verification

### Prerequisites
- Python `3.12+` with [`uv`](https://docs.astral.sh/uv/)
- Node.js `20+` and `npm`

### 1. Optional Environment Keys
Create a `.env` file in the repository root if you want live OpenAQ, NASA FIRMS, or LLM provider calls. **All features work offline/zero-key** via Open-Meteo, deterministic ClaimGuard fallback, and Sample Replay if keys are omitted:

```env
OPENAQ_API_KEY=
NASA_FIRMS_MAP_KEY=
GEMINI_API_KEY=
NVIDIA_API_KEY=
```

### 2. Backend (`FastAPI` + `sqlite3`)
Run from `backend/` in Windows PowerShell:

```powershell
cd backend
uv sync
uv run uvicorn app.main:app --reload --port 8000
```

Run linter, full unit/API test suite, and ClaimGuard evaluation suite:

```powershell
cd backend
uv run python -m ruff check .
uv run python -m pytest -v
uv run python -m app.evals.claimguard_eval
```

### 3. Frontend (`React 19` + `Vite` + `MapLibre GL JS`)
Vite proxies `/api/*` requests to `http://127.0.0.1:8000` automatically:

```powershell
cd frontend
npm install
npm run dev
```

Build for production:

```powershell
cd frontend
npm run build
```
