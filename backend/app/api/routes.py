from __future__ import annotations

import json
import math
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.config import APP_SERVICE_SLUG, settings
from app.core.aqi import compute_dual_aqi
from app.core.claimguard import (
    FactGraph,
    FallbackReason,
    GenerationMode,
    LanguageCode,
    advisory_cache_key,
    generate_advisory,
    get_cached_advisory,
    save_cached_advisory,
)
from app.core.fusion import fuse_station_readings
from app.core.ratelimit import SlidingWindowRateLimiter, extract_client_ip
from app.core.singleflight import singleflight
from app.evals.claimguard_eval import SUMMARY_OUTPUT_PATH
from app.services.firms import fetch_nearby_hotspots, fetch_nearby_hotspots_with_wind
from app.services.open_meteo import (
    extract_pm25_trend_and_cleanest_window,
    extract_six_pollutants,
    fetch_open_meteo_bundle,
)
from app.services.openaq import fetch_nearby_pm25_stations

router = APIRouter()
advisory_rate_limiter = SlidingWindowRateLimiter(
    max_tracked_ips=settings.rate_limit_max_tracked_ips,
)


def _current(bundle: dict[str, Any], section: str) -> dict[str, Any]:
    value = bundle.get(section)
    if not isinstance(value, dict):
        return {}
    current = value.get("current")
    return current if isinstance(current, dict) else {}


def _optional_float(value: Any, *, allow_negative: bool = False) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(result):
        return None
    if not allow_negative and result < 0:
        return None
    return result


@router.get(
    "/api/v1/health",
    tags=["System"],
    summary="Service health check",
    description="Verify backend service availability and active runtime phase.",
)
async def health(response: Response) -> dict[str, str]:
    response.headers["Cache-Control"] = "no-store"
    return {
        "status": "ok",
        "service": APP_SERVICE_SLUG,
        "phase": "phase-1",
    }


@router.get(
    "/api/v1/air/current",
    tags=["Air Quality & Provenance"],
    summary="Fused PM2.5, 48h trend, cleanest window, and 6-pollutant snapshot",
    description=(
        "Fuses fresh (<6h) OpenAQ ground sensors with wind-aware IDW, excludes spike "
        "outliers, computes India NAQI and US EPA 2024 AQI, attaches NASA FIRMS upwind "
        "hotspots, and extracts 48h PM2.5 trend, cleanest 2h walk window, and 6-pollutant telemetry."
    ),
)
async def get_current_air(
    response: Response,
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "public, max-age=60, s-maxage=300"
    bundle = await fetch_open_meteo_bundle(lat, lon)
    air_current = _current(bundle, "air_quality")
    weather_current = _current(bundle, "weather")

    pm25_val = _optional_float(air_current.get("pm2_5"))
    pm10 = _optional_float(air_current.get("pm10"))
    no2 = _optional_float(air_current.get("nitrogen_dioxide"))
    o3 = _optional_float(air_current.get("ozone"))
    so2 = _optional_float(air_current.get("sulphur_dioxide"))
    carbon_monoxide = _optional_float(air_current.get("carbon_monoxide"))
    co_mg_m3 = carbon_monoxide / 1000.0 if carbon_monoxide is not None else None

    wind_speed = _optional_float(weather_current.get("wind_speed_10m"))
    wind_from = _optional_float(weather_current.get("wind_direction_10m"))
    temperature = _optional_float(
        weather_current.get("temperature_2m"),
        allow_negative=True,
    )

    readings = await fetch_nearby_pm25_stations(lat, lon)
    thermal_hotspots = await fetch_nearby_hotspots_with_wind(
        lat,
        lon,
        radius_km=50.0,
        wind_from_deg=wind_from,
    )
    fusion = fuse_station_readings(
        target_lat=lat,
        target_lon=lon,
        readings=readings,
        wind_from_deg=wind_from,
        wind_speed_ms=wind_speed,
        fallback_pm25=float(pm25_val) if pm25_val is not None else None,
    )

    aqi = compute_dual_aqi(
        pm25=fusion.fused_pm25,
        pm10=pm10,
        no2=no2,
        o3=o3,
        so2=so2,
        co_mg_m3=co_mg_m3,
    )
    pollutants = extract_six_pollutants(bundle, fused_pm25=fusion.fused_pm25)
    trend_48h, cleanest_window_24h = extract_pm25_trend_and_cleanest_window(bundle)

    return {
        "coordinates": {"lat": lat, "lon": lon},
        "source_type": fusion.source_type,
        "cache_hit": bool(bundle.get("cache_hit", False)),
        "pm25_ug_m3": fusion.fused_pm25,
        "pm25_uncertainty_ug_m3": fusion.uncertainty_pm25,
        "pm10_ug_m3": pm10,
        "pollutants": pollutants,
        "pm25_trend_48h": trend_48h,
        "cleanest_window_24h": cleanest_window_24h,
        "wind": {
            "speed_ms": wind_speed,
            "from_deg": wind_from,
            "temperature_c": temperature,
        },
        "aqi": {
            "india_naqi": aqi.india_naqi,
            "india_category": aqi.india_category,
            "india_prominent_pollutant": aqi.india_prominent_pollutant,
            "india_official_compliant": aqi.india_official_compliant,
            "estimated_grap_stage": aqi.estimated_grap_stage,
            "us_epa_aqi": aqi.us_epa_aqi,
            "us_epa_category": aqi.us_epa_category,
        },
        "provenance": {
            "used_stations": fusion.used_stations,
            "excluded_stations": [asdict(item) for item in fusion.excluded_stations],
            "spike_rejections": [asdict(item) for item in fusion.spike_rejections],
        },
        "thermal_hotspots": {
            "count_50km": thermal_hotspots["count_50km"],
            "upwind_count": thermal_hotspots["upwind_count"],
            "nearest_km": thermal_hotspots["nearest_km"],
            "max_frp_mw": thermal_hotspots["max_frp_mw"],
        },
    }


@router.get(
    "/api/v1/hotspots",
    tags=["Thermal Plumes"],
    summary="Nearby NASA FIRMS thermal hotspots",
    description="Return VIIRS active thermal detections within radius_km ordered by distance.",
)
async def get_hotspots(
    response: Response,
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    radius_km: float = Query(50.0, ge=1.0, le=200.0),
    days: int = Query(2, ge=1, le=10),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "public, max-age=60, s-maxage=300"
    hotspots = await fetch_nearby_hotspots(lat, lon, radius_km=radius_km, days=days)
    return {
        "coordinates": {"lat": lat, "lon": lon},
        "radius_km": radius_km,
        "days": days,
        "count": len(hotspots),
        "hotspots": hotspots,
    }


def _reject_bool_value(value: Any) -> Any:
    if isinstance(value, bool):
        # Pydantic v2 validator requires ValueError to return HTTP 422.
        raise ValueError("Boolean is not a valid numeric telemetry value")  # noqa: TRY004
    return value


class WindInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    speed_ms: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    from_deg: float | None = Field(default=None, ge=0.0, le=360.0, allow_inf_nan=False)

    @field_validator("speed_ms", "from_deg", mode="before")
    @classmethod
    def _reject_bools(cls, value: Any) -> Any:
        return _reject_bool_value(value)


class AqiInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    india_naqi: int | None = Field(default=None, ge=0, le=500)
    india_category: str | None = Field(default=None, max_length=64)
    us_epa_aqi: int | None = Field(default=None, ge=0, le=500)
    us_category: str | None = Field(default=None, max_length=64)
    us_epa_category: str | None = Field(default=None, max_length=64)

    @field_validator("india_naqi", "us_epa_aqi", mode="before")
    @classmethod
    def _reject_bools(cls, value: Any) -> Any:
        return _reject_bool_value(value)


class StationRef(BaseModel):
    model_config = ConfigDict(extra="ignore")


class ProvenanceInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    used_stations: list[StationRef] | None = Field(default=None, max_length=200)


class ThermalHotspotsInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    upwind_count: int | None = Field(default=None, ge=0)

    @field_validator("upwind_count", mode="before")
    @classmethod
    def _reject_bools(cls, value: Any) -> Any:
        return _reject_bool_value(value)


class CoordinatesInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    lat: float | None = Field(default=None, ge=-90.0, le=90.0, allow_inf_nan=False)
    lon: float | None = Field(default=None, ge=-180.0, le=180.0, allow_inf_nan=False)

    @field_validator("lat", "lon", mode="before")
    @classmethod
    def _reject_bools(cls, value: Any) -> Any:
        return _reject_bool_value(value)


class ReadingInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    coordinates: CoordinatesInput | None = None
    pm25_ug_m3: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    source_type: str | None = Field(default=None, max_length=64)
    wind: WindInput | None = None
    aqi: AqiInput | None = None
    provenance: ProvenanceInput | None = None
    thermal_hotspots: ThermalHotspotsInput | None = None

    @field_validator("pm25_ug_m3", mode="before")
    @classmethod
    def _reject_bools(cls, value: Any) -> Any:
        return _reject_bool_value(value)


class AdvisoryRequest(BaseModel):
    language: LanguageCode = "en"
    lat: float | None = Field(default=None, ge=-90.0, le=90.0, allow_inf_nan=False)
    lon: float | None = Field(default=None, ge=-180.0, le=180.0, allow_inf_nan=False)
    coordinates: CoordinatesInput | None = None
    pm25_ug_m3: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    india_naqi: int | None = Field(default=None, ge=0, le=500)
    india_category: str | None = Field(default=None, max_length=64)
    us_epa_aqi: int | None = Field(default=None, ge=0, le=500)
    us_category: str | None = Field(default=None, max_length=64)
    wind_speed_ms: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    wind_direction_deg: float | None = Field(
        default=None, ge=0.0, le=360.0, allow_inf_nan=False
    )
    upwind_hotspot_count: int | None = Field(default=None, ge=0)
    active_station_count: int | None = Field(default=None, ge=0)
    is_regional_estimate: bool | None = None

    # Optional nested /api/v1/air/current fields
    source_type: str | None = Field(default=None, max_length=64)
    wind: WindInput | None = None
    aqi: AqiInput | None = None
    provenance: ProvenanceInput | None = None
    thermal_hotspots: ThermalHotspotsInput | None = None
    reading: ReadingInput | None = None

    @field_validator(
        "lat",
        "lon",
        "pm25_ug_m3",
        "india_naqi",
        "us_epa_aqi",
        "wind_speed_ms",
        "wind_direction_deg",
        "upwind_hotspot_count",
        "active_station_count",
        mode="before",
    )
    @classmethod
    def _reject_bool_on_numeric_fields(cls, value: Any) -> Any:
        return _reject_bool_value(value)

    def resolve_coordinates(self) -> tuple[float | None, float | None]:
        coord_block = (
            self.coordinates
            if self.coordinates is not None
            else (self.reading.coordinates if self.reading is not None else None)
        )
        lat = self.lat if self.lat is not None else (coord_block.lat if coord_block else None)
        lon = self.lon if self.lon is not None else (coord_block.lon if coord_block else None)
        return lat, lon

    def to_fact_graph(self) -> FactGraph:
        src = self.reading
        aqi_block = self.aqi if self.aqi is not None else (src.aqi if src is not None else None)
        wind_block = self.wind if self.wind is not None else (src.wind if src is not None else None)
        prov_block = (
            self.provenance
            if self.provenance is not None
            else (src.provenance if src is not None else None)
        )
        hotspot_block = (
            self.thermal_hotspots
            if self.thermal_hotspots is not None
            else (src.thermal_hotspots if src is not None else None)
        )

        pm25 = (
            self.pm25_ug_m3
            if self.pm25_ug_m3 is not None
            else (src.pm25_ug_m3 if src is not None else None)
        )
        india_naqi = (
            self.india_naqi
            if self.india_naqi is not None
            else (aqi_block.india_naqi if aqi_block is not None else None)
        )
        india_category = (
            _optional_str(self.india_category)
            if self.india_category is not None
            else _optional_str(aqi_block.india_category if aqi_block is not None else None)
        )
        us_epa_aqi = (
            self.us_epa_aqi
            if self.us_epa_aqi is not None
            else (aqi_block.us_epa_aqi if aqi_block is not None else None)
        )
        us_category = (
            _optional_str(self.us_category)
            if self.us_category is not None
            else _optional_str(
                (aqi_block.us_category or aqi_block.us_epa_category)
                if aqi_block is not None
                else None
            )
        )
        wind_speed = (
            self.wind_speed_ms
            if self.wind_speed_ms is not None
            else (wind_block.speed_ms if wind_block is not None else None)
        )
        wind_dir = (
            self.wind_direction_deg
            if self.wind_direction_deg is not None
            else (wind_block.from_deg if wind_block is not None else None)
        )

        derived_stations = (
            len(prov_block.used_stations)
            if prov_block is not None and prov_block.used_stations is not None
            else 0
        )
        active_stations = (
            self.active_station_count
            if self.active_station_count is not None
            else derived_stations
        )

        derived_upwind = (
            hotspot_block.upwind_count
            if hotspot_block is not None and hotspot_block.upwind_count is not None
            else 0
        )
        upwind_hotspots = (
            self.upwind_hotspot_count
            if self.upwind_hotspot_count is not None
            else derived_upwind
        )

        source_type = _optional_str(self.source_type) or _optional_str(
            src.source_type if src is not None else None
        )
        is_regional = (
            self.is_regional_estimate
            if self.is_regional_estimate is not None
            else source_type == "regional_estimate"
        )

        return FactGraph(
            pm25_ug_m3=pm25,
            india_naqi=india_naqi,
            india_category=india_category,
            us_epa_aqi=us_epa_aqi,
            us_category=us_category,
            wind_speed_ms=wind_speed,
            wind_direction_deg=wind_dir,
            upwind_hotspot_count=upwind_hotspots,
            active_station_count=active_stations,
            is_regional_estimate=is_regional,
        )


def _optional_str(value: str | None) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


class AdvisoryResponse(BaseModel):
    language: LanguageCode
    headline: str
    advisory: str
    actions: list[str]
    verified_slots: dict[str, Any]
    generation_mode: GenerationMode
    fallback_reason: FallbackReason | None


@router.post(
    "/api/v1/air/advisory",
    response_model=AdvisoryResponse,
    tags=["Advisory Engine"],
    summary="Generate verified multilingual advisory",
    description=(
        "Generate an English, Hindi, Hinglish, or Kannada air-quality advisory grounded "
        "in a typed FactGraph with slot and policy verification."
    ),
)
async def post_air_advisory(
    payload: AdvisoryRequest,
    request: Request,
    response: Response,
) -> AdvisoryResponse:
    response.headers["Cache-Control"] = "no-store"
    client_ip = extract_client_ip(
        request,
        trust_proxy_headers=settings.trust_proxy_headers,
        trusted_proxy_hops=settings.trusted_proxy_hops,
    )
    decision = advisory_rate_limiter.check(
        client_ip,
        max_requests=settings.advisory_rate_limit_requests,
        window_seconds=settings.advisory_rate_limit_window_seconds,
    )
    if not decision.allowed:
        raise HTTPException(
            status_code=429,
            detail="Advisory rate limit exceeded; retry shortly.",
            headers={
                "Retry-After": str(decision.retry_after_seconds),
                "Cache-Control": "no-store",
            },
        )

    fg = payload.to_fact_graph()
    lat, lon = payload.resolve_coordinates()
    cache_key = advisory_cache_key(fg, payload.language, lat=lat, lon=lon)

    cached = get_cached_advisory(cache_key)
    if cached is not None:
        return AdvisoryResponse(**asdict(cached))

    async def _generate_and_cache() -> Any:
        rechecked = get_cached_advisory(cache_key)
        if rechecked is not None:
            return rechecked
        generated = await generate_advisory(fg, payload.language)
        if generated.generation_mode == "llm_verified":
            save_cached_advisory(cache_key, generated)
        return generated

    result = await singleflight.do(("advisory", cache_key), _generate_and_cache)
    return AdvisoryResponse(**asdict(result))


@router.get(
    "/api/v1/evals/claimguard",
    tags=["Evaluations"],
    summary="Read latest multilingual advisory benchmark",
    description="Return the latest offline verification benchmark metrics from latest_eval_summary.json.",
)
async def get_claimguard_eval_summary() -> dict[str, Any]:
    if not SUMMARY_OUTPUT_PATH.is_file():
        raise HTTPException(
            status_code=404,
            detail="ClaimGuard evaluation summary not found; run app.evals.claimguard_eval",
        )
    try:
        payload = json.loads(SUMMARY_OUTPUT_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise HTTPException(
            status_code=500,
            detail="Failed to read ClaimGuard evaluation summary",
        ) from exc
    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=500,
            detail="Invalid ClaimGuard evaluation summary payload",
        )
    return payload