# Brisa — Spatial Air Quality Telemetry & Plume Provenance

![Brisa Architecture](docs/architecture.svg)

Brisa computes hyper-local PM2.5 estimates from OpenAQ ground stations, Open-Meteo atmospheric data, and NASA FIRMS fire detections. The backend uses **FastAPI** and standard-library **`sqlite3`**. The frontend uses **React 19** and **MapLibre GL JS**.

---

## Wind-Aware Sensor Fusion

Most air-quality tools read only the nearest ground sensor. A single sensor can sit downwind, report a fault spike, or hold stale data.

Brisa applies four rules before it computes a neighborhood PM2.5 value:

- **Freshness Gate:** Exclude OpenAQ v3 readings older than **6 hours** (`stale_or_invalid`). Mark excluded stations on the map and in the telemetry list.
- **Spike Rejection:** Reject any station that exceeds both `3×` the local median and `+25 µg/m³` above the median (`exceeds_3x_median_and_25_ug_m3`).
- **Wind-Aware IDW:** Weight each valid station by `1 / (d + 0.5)²`. Multiply stations inside the `±60°` upwind cone by `1 + 0.6 · cos(Δθ) · min(1, v / 5)` using 10 m Open-Meteo wind vectors.
- **Regional Fallback:** Label the output as **Regional Estimate** (Open-Meteo CAMS) or **Unavailable** when no valid ground stations exist within 25 km. Never generate synthetic data on live endpoints.
- **Thermal Plume Attribution:** Query NASA FIRMS VIIRS hotspots within 50 km. Calculate distance, bearing, radiative power (FRP in MW), and `±60°` upwind intersection. Click any hotspot marker to copy an attribution brief.

---

## Core Models & Citizen Tools

### 1. Dual AQI Grading (`backend/app/core/aqi.py`)
Brisa grades every reading under two standards:
- **US EPA AQI (2024 PM2.5):** Uses the `9.0 µg/m³` Good upper limit (`0–50`) through Hazardous (`500` cap above `325.4 µg/m³`).
- **India NAQI (CPCB) & GRAP Stage:** Applies CPCB breakpoints for PM2.5, PM10, NO₂, O₃, SO₂, and CO. Reports 3-pollutant compliance (`india_official_compliant`) and estimates Delhi **GRAP Stage I–IV**.

### 2. Cleanest Walk Window, 48h Trend & 6-Pollutant Snapshot (`backend/app/services/open_meteo.py`)
- **Cleanest Walk Window:** Scans the next 24 hours of Open-Meteo hourly PM2.5 data and returns the lowest rolling 2-hour window.
- **48h PM2.5 Trend:** Exposes 48 hourly points (`-24h` observed to `+24h` forecast) as an inline SVG sparkline.
- **6-Pollutant Snapshot:** Displays current `PM2.5`, `PM10`, `O₃`, `NO₂`, `SO₂` (`µg/m³`), and `CO` (`mg/m³`) from the existing Open-Meteo air-quality query.

### 3. Haze Visibility, Lung Dose & Indoor Decay (`frontend/src/lib/exposurePhysics.ts`)
- **Mie Optical Visibility:** Computes atmospheric extinction (`b_ext`), Koschmieder visual range (`3.912 / b_ext` km), and horizon contrast `exp(-b_ext · d)` on a canvas against a `5 µg/m³` baseline.
- **Inhaled Lung Dose:** Combines minute ventilation (`Rest`, `Walk`, `Run/Cycle`), mask filtration (`None`, `Surgical`, `N95`), and duration (`15 min – 4 h`) against the `300 µg/day` WHO 24h reference (`15 µg/m³ × 20 m³/day`).
- **Indoor Mass Balance:** Models 4-hour indoor PM2.5 decay (`dC_in/dt`) across window states (`Closed`, `Open`) and purifier CADR (`Off`, `Eco`, `Turbo`).

### 4. Zero-Login Pinned Places (`frontend/src/components/BrisaMap.tsx`)
- Save up to 4 custom locations in browser `localStorage`.
- Click a pinned place to jump the map and refresh telemetry.

---

## Verified Multilingual Advisory Engine

The advisory engine (`backend/app/core/claimguard.py`) builds health guidance in **English (`en`)**, **Hindi (`hi`)**, **Hinglish (`hinglish`)**, and **Kannada (`kn`)** from a typed `FactGraph`.

- **Provider Failover:** Calls **Gemini** (`gemini-2.5-flash`), fails over to **NVIDIA NIM** (`nvidia/nemotron-3.5-lightning-30b-a3b`) under an outer timeout, and falls back to an offline deterministic generator when keys are absent or verification fails.
- **Slot & Policy Checks:**
  - Parses prose numbers (including `.5 m/s`) and structured slots without coercing integer counts to floats.
  - Enforces unit binding (for example, rejects `mg/m³` on PM2.5 and accepts `µg/m³` or `ug/m³`).
  - Rejects ungrounded pollutant figures (`PM10`, `NO2`, `SO2`, `CO2`, `O3`).
  - Enforces severity-band consistency and regional-estimate disclosure.

### Verified Offline Benchmark (`backend/app/evals/latest_eval_summary.json`)

| Metric | Verified Result |
|---|---|
| **Backend Test Suite (`pytest`)** | **63 / 63 passed** |
| **Multilingual Eval Cases (`app.evals.claimguard_eval`)** | **25 / 25 passed** (`en`, `hi`, `hinglish`, `kn`) |
| **Slot-Verifier Pass Rate (Grounded)** | **100.0% (`10 / 10`)** |
| **Adversarial Catch Rate (Traps)** | **100.0% (`15 / 15`)** |
| **Verifier Latency (`p50` / `mean` / `max`)** | **`0.174 ms` / `0.232 ms` / `0.578 ms`** |

Categories tested: `grounded` (`8/8`), `swapped_number` (`5/5`), `hallucinated_pollutant` (`4/4`), `regional_contradiction` (`4/4`), and `unavailable_source` (`4/4`).

---

## Atmospheric Stress-Test Lab & API Portal

- **API Portal:** Open `http://127.0.0.1:8000/docs` to view the dark-mode **Scalar** API reference.
- **API & Eval Lab Drawer:** Switch between **Auto**, **Live API**, and **Sample Replay** modes, inspect raw `/api/v1/air/current` and `/api/v1/hotspots` JSON, and check SQLite `cache_hit` status and latency.
- **Atmospheric Stress-Test Lab Presets:**
  1. **Extreme Peak** — Delhi NCR (`PM2.5 > 350 µg/m³`, EPA 500 cap, GRAP Stage IV, spike and stale exclusions).
  2. **Thermal Inversion** — Bengaluru (`PM2.5 ~115 µg/m³`, `0.9 m/s` inversion, industrial spike rejection).
  3. **Biomass Plume** — Punjab (`7.4 m/s` NW wind with upwind FIRMS thermal plumes).
  4. **Monsoon Washout** — Kochi (`PM2.5 < 12 µg/m³` coastal baseline).
- **Secret Scanning:** `.github/workflows/secret-scan.yml` runs TruffleHog on `push` and `pull_request` events.

---

## Local Setup & Verification

### Prerequisites
- Python `3.12+` with [`uv`](https://docs.astral.sh/uv/)
- Node.js `20+` and `npm`

### 1. Optional Environment Keys
Create `.env` in the repository root for live OpenAQ, NASA FIRMS, or LLM requests. All core workflows run offline when keys are empty:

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

Run the linter, test suite, and multilingual verification suite:

```powershell
cd backend
uv run python -m ruff check .
uv run python -m pytest -v
uv run python -m app.evals.claimguard_eval
```

### 3. Frontend (`React 19` + `Vite` + `MapLibre GL JS`)
Vite proxies `/api/*` requests to `http://127.0.0.1:8000`:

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
