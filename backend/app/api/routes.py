from __future__ import annotations

import asyncio
import json
import logging
import math
from dataclasses import asdict
from typing import Annotated, Any

import httpx
from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.config import APP_SERVICE_SLUG, APP_VERSION, settings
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
from app.core.fusion import fuse_station_readings, haversine_km
from app.core.ratelimit import SlidingWindowRateLimiter, extract_client_ip
from app.core.singleflight import singleflight
from app.db import grid_cell
from app.evals.claimguard_eval import SUMMARY_OUTPUT_PATH
from app.services.firms import (
    DEFAULT_HOTSPOTS_DAYS,
    fetch_nearby_hotspots,
    summarize_hotspots_with_wind,
)
from app.services.geocode import GeocodeError, normalize_geocode_query, search_places
from app.services.open_meteo import (
    extract_pm25_trend_and_cleanest_window,
    extract_six_pollutants,
    fetch_open_meteo_bundle,
    get_cached_open_meteo_bundle,
)
from app.services.openaq import fetch_nearby_pm25_stations
from app.services.osrm import (
    TRAVEL_MODE_VENTILATION_L_MIN,
    WHO_DAILY_INHALED_BUDGET_UG,
    OsrmRoutingError,
    TravelMode,
    compute_route_exposure,
    fetch_osrm_routes,
    order_unique_cells_for_routes,
    sample_linestring_points,
)

router = APIRouter()
logger = logging.getLogger(__name__)
air_rate_limiter = SlidingWindowRateLimiter(
    max_tracked_ips=settings.rate_limit_max_tracked_ips,
)
hotspots_rate_limiter = SlidingWindowRateLimiter(
    max_tracked_ips=settings.rate_limit_max_tracked_ips,
)
routes_rate_limiter = SlidingWindowRateLimiter(
    max_tracked_ips=settings.rate_limit_max_tracked_ips,
)
advisory_rate_limiter = SlidingWindowRateLimiter(
    max_tracked_ips=settings.rate_limit_max_tracked_ips,
)
geocode_rate_limiter = SlidingWindowRateLimiter(
    max_tracked_ips=settings.rate_limit_max_tracked_ips,
)


def _enforce_ip_rate_limit(
    limiter: SlidingWindowRateLimiter,
    request: Request,
    *,
    max_requests: int,
    window_seconds: int,
    detail: str,
) -> None:
    client_ip = extract_client_ip(
        request,
        trust_proxy_headers=settings.trust_proxy_headers,
        trusted_proxy_hops=settings.trusted_proxy_hops,
    )
    decision = limiter.check(
        client_ip,
        max_requests=max_requests,
        window_seconds=window_seconds,
    )
    if not decision.allowed:
        raise HTTPException(
            status_code=429,
            detail=detail,
            headers={
                "Retry-After": str(decision.retry_after_seconds),
                "Cache-Control": "no-store",
            },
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
        "version": APP_VERSION,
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
    request: Request,
    response: Response,
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
) -> dict[str, Any]:
    _enforce_ip_rate_limit(
        air_rate_limiter,
        request,
        max_requests=settings.air_rate_limit_requests,
        window_seconds=settings.air_rate_limit_window_seconds,
        detail="Air quality rate limit exceeded; retry shortly.",
    )
    response.headers["Cache-Control"] = "public, max-age=60, s-maxage=300"

    bundle_res, readings_res, hotspots_res = await asyncio.gather(
        fetch_open_meteo_bundle(lat, lon),
        fetch_nearby_pm25_stations(lat, lon),
        fetch_nearby_hotspots(
            lat,
            lon,
            radius_km=50.0,
            days=DEFAULT_HOTSPOTS_DAYS,
        ),
        return_exceptions=True,
    )

    if isinstance(bundle_res, BaseException):
        if isinstance(bundle_res, httpx.TimeoutException):
            raise HTTPException(
                status_code=504,
                detail="Upstream air quality service timed out.",
                headers={"Cache-Control": "no-store"},
            ) from bundle_res
        if isinstance(bundle_res, (httpx.HTTPError, ValueError)):
            raise HTTPException(
                status_code=503,
                detail="Air quality telemetry is temporarily unavailable.",
                headers={"Cache-Control": "no-store"},
            ) from bundle_res
        raise bundle_res
    bundle = bundle_res

    if isinstance(readings_res, BaseException):
        if isinstance(readings_res, (httpx.HTTPError, ValueError)):
            logger.warning(
                "OpenAQ lookup failed for (%s, %s); falling back to Open-Meteo: %s",
                lat,
                lon,
                readings_res,
            )
            readings = []
        else:
            raise readings_res
    else:
        readings = readings_res

    if isinstance(hotspots_res, BaseException):
        if isinstance(hotspots_res, (httpx.HTTPError, ValueError)):
            logger.warning(
                "NASA FIRMS lookup failed for (%s, %s); continuing without hotspots: %s",
                lat,
                lon,
                hotspots_res,
            )
            hotspots = []
        else:
            raise hotspots_res
    else:
        hotspots = hotspots_res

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

    thermal_hotspots = summarize_hotspots_with_wind(
        hotspots,
        lat=lat,
        lon=lon,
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
    request: Request,
    response: Response,
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    radius_km: float = Query(50.0, ge=1.0, le=200.0),
    days: int = Query(DEFAULT_HOTSPOTS_DAYS, ge=1, le=10),
) -> dict[str, Any]:
    _enforce_ip_rate_limit(
        hotspots_rate_limiter,
        request,
        max_requests=settings.hotspots_rate_limit_requests,
        window_seconds=settings.hotspots_rate_limit_window_seconds,
        detail="Hotspot search rate limit exceeded; retry shortly.",
    )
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
    _enforce_ip_rate_limit(
        advisory_rate_limiter,
        request,
        max_requests=settings.advisory_rate_limit_requests,
        window_seconds=settings.advisory_rate_limit_window_seconds,
        detail="Advisory rate limit exceeded; retry shortly.",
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


MAX_ROUTE_CORRIDOR_KM = 25.0
MIN_ROUTE_CORRIDOR_KM = 0.1
MAX_ROUTE_UNCACHED_CELL_LOOKUPS = 4


def _combine_route_source_types(sources: list[str]) -> str:
    if "live_fused" in sources:
        return "live_fused"
    if "cached" in sources:
        return "cached"
    return "fallback"


async def _resolve_cell_pm25(
    g_lat: float,
    g_lon: float,
    *,
    preloaded_bundle: dict[str, Any] | None = None,
) -> tuple[float | None, str, bool]:
    if preloaded_bundle is not None:
        bundle = preloaded_bundle
        try:
            readings = await fetch_nearby_pm25_stations(g_lat, g_lon)
        except (httpx.HTTPError, ValueError) as exc:
            logger.warning(
                "OpenAQ lookup failed for (%s, %s); falling back to Open-Meteo: %s",
                g_lat,
                g_lon,
                exc,
            )
            readings = []
    else:
        bundle_res, readings_res = await asyncio.gather(
            fetch_open_meteo_bundle(g_lat, g_lon),
            fetch_nearby_pm25_stations(g_lat, g_lon),
            return_exceptions=True,
        )
        if isinstance(bundle_res, BaseException):
            if isinstance(bundle_res, (httpx.HTTPError, ValueError)):
                return None, "fallback", False
            raise bundle_res
        bundle = bundle_res
        if isinstance(readings_res, BaseException):
            if isinstance(readings_res, (httpx.HTTPError, ValueError)):
                logger.warning(
                    "OpenAQ lookup failed for (%s, %s); falling back to Open-Meteo: %s",
                    g_lat,
                    g_lon,
                    readings_res,
                )
                readings = []
            else:
                raise readings_res
        else:
            readings = readings_res

    air_current = _current(bundle, "air_quality")
    weather_current = _current(bundle, "weather")
    pm25_val = _optional_float(air_current.get("pm2_5"))
    wind_speed = _optional_float(weather_current.get("wind_speed_10m"))
    wind_from = _optional_float(weather_current.get("wind_direction_10m"))

    fusion = fuse_station_readings(
        target_lat=g_lat,
        target_lon=g_lon,
        readings=readings,
        wind_from_deg=wind_from,
        wind_speed_ms=wind_speed,
        fallback_pm25=float(pm25_val) if pm25_val is not None else None,
    )
    cache_hit = bool(bundle.get("cache_hit", False))
    if fusion.fused_pm25 is None:
        return None, "fallback", cache_hit
    if fusion.source_type == "live_fused":
        return float(fusion.fused_pm25), ("cached" if cache_hit else "live_fused"), cache_hit
    return float(fusion.fused_pm25), "fallback", cache_hit


@router.get(
    "/api/v1/routes/compare",
    tags=["Clean-Air Routing"],
    summary="Compare fastest vs. cleanest walking/cycling corridors",
    description=(
        "Fetches up to 3 OpenStreetMap OSRM pedestrian or cycling routes (the router may "
        "return fewer depending on street topology) between Point A and Point B, samples "
        "evenly spaced points along each LineString deduplicated to 2-decimal spatial grid "
        "cells, and compares cumulative inhaled PM2.5 dose against a Modeled 24h Reference "
        "(300 ug; WHO 15 ug/m3 x assumed 20 m3/day)."
    ),
)
async def compare_routes(
    request: Request,
    response: Response,
    origin_lat: float = Query(..., ge=-90.0, le=90.0),
    origin_lon: float = Query(..., ge=-180.0, le=180.0),
    dest_lat: float = Query(..., ge=-90.0, le=90.0),
    dest_lon: float = Query(..., ge=-180.0, le=180.0),
    mode: Annotated[TravelMode, Query()] = "foot",
) -> dict[str, Any]:
    _enforce_ip_rate_limit(
        routes_rate_limiter,
        request,
        max_requests=settings.routes_rate_limit_requests,
        window_seconds=settings.routes_rate_limit_window_seconds,
        detail="Route comparison rate limit exceeded; retry shortly.",
    )
    coords = (origin_lat, origin_lon, dest_lat, dest_lon)
    if not all(math.isfinite(val) for val in coords):
        raise HTTPException(
            status_code=422,
            detail="Origin and destination coordinates must be finite numbers.",
        )

    straight_km = haversine_km(origin_lat, origin_lon, dest_lat, dest_lon)
    if straight_km < MIN_ROUTE_CORRIDOR_KM:
        raise HTTPException(
            status_code=422,
            detail="Origin and destination must be at least 100 meters apart.",
        )
    if straight_km > MAX_ROUTE_CORRIDOR_KM:
        raise HTTPException(
            status_code=422,
            detail="Corridor distance exceeds the 25 km limit for walking and cycling routes.",
        )

    try:
        osrm_routes, osrm_cache_hit = await fetch_osrm_routes(
            origin_lat,
            origin_lon,
            dest_lat,
            dest_lon,
            mode=mode,
        )
    except OsrmRoutingError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    route_samples = [sample_linestring_points(route.coordinates) for route in osrm_routes]
    ordered_cells = order_unique_cells_for_routes(route_samples)

    # Reuse probed cached snapshots directly so mid-loop TTL expiry never triggers extra live calls.
    cached_targets: list[tuple[tuple[float, float], dict[str, Any]]] = []
    uncached_targets: list[tuple[float, float]] = []
    seen_uncached: set[tuple[float, float]] = set()
    for cell in ordered_cells:
        c_lat, c_lon = cell
        cached_bundle = get_cached_open_meteo_bundle(c_lat, c_lon)
        if cached_bundle is not None:
            cached_targets.append((cell, cached_bundle))
        elif cell not in seen_uncached:
            seen_uncached.add(cell)
            uncached_targets.append(cell)

    targets: list[tuple[tuple[float, float], dict[str, Any] | None]] = [
        *cached_targets,
        *((cell, None) for cell in uncached_targets[:MAX_ROUTE_UNCACHED_CELL_LOOKUPS]),
    ]
    resolved_cells: dict[tuple[float, float], tuple[float, str]] = {}
    if targets:
        results = await asyncio.gather(
            *(
                _resolve_cell_pm25(
                    cell[0],
                    cell[1],
                    preloaded_bundle=preloaded,
                )
                for cell, preloaded in targets
            ),
            return_exceptions=True,
        )
        for (cell, _), res in zip(targets, results, strict=True):
            if isinstance(res, BaseException):
                if isinstance(res, (httpx.HTTPError, ValueError)):
                    logger.warning(
                        "Cell PM2.5 lookup failed for (%s, %s); skipping cell: %s",
                        cell[0],
                        cell[1],
                        res,
                    )
                    continue
                raise res
            pm25, src_type, _cache_hit = res
            if pm25 is not None:
                resolved_cells[cell] = (pm25, src_type)

    if not resolved_cells:
        raise HTTPException(
            status_code=503,
            detail="Air quality telemetry is temporarily unavailable along this corridor.",
        )

    def _cell_value(pt: tuple[float, float]) -> tuple[float, str]:
        cell = grid_cell(pt[0], pt[1])
        direct = resolved_cells.get(cell)
        if direct is not None:
            return direct
        nearest_cell = min(
            resolved_cells.keys(),
            key=lambda c: haversine_km(pt[0], pt[1], c[0], c[1]),
        )
        nearest_pm25, _ = resolved_cells[nearest_cell]
        return nearest_pm25, "fallback"

    evaluated: list[dict[str, Any]] = []
    for idx, (route, pts) in enumerate(zip(osrm_routes, route_samples, strict=True)):
        sampled_payload: list[dict[str, float]] = []
        point_sources: list[str] = []
        for p_lat, p_lon in pts:
            pm25_val, src = _cell_value((p_lat, p_lon))
            sampled_payload.append(
                {
                    "lat": round(p_lat, 5),
                    "lon": round(p_lon, 5),
                    "pm25_ug_m3": round(pm25_val, 2),
                }
            )
            point_sources.append(src)

        avg_pm25 = sum(item["pm25_ug_m3"] for item in sampled_payload) / len(sampled_payload)
        peak_pm25 = max(item["pm25_ug_m3"] for item in sampled_payload)
        inhaled_ug, who_pct = compute_route_exposure(
            duration_s=route.duration_s,
            avg_pm25_ug_m3=avg_pm25,
            mode=mode,
        )
        route_source = _combine_route_source_types(point_sources)
        evaluated.append(
            {
                "id": f"route-{idx}",
                "_duration_s": route.duration_s,
                "_distance_m": route.distance_m,
                "_inhaled_ug": inhaled_ug,
                "distance_km": round(route.distance_m / 1000.0, 2),
                "duration_min": round(route.duration_s / 60.0, 1),
                "avg_pm25_ug_m3": round(avg_pm25, 2),
                "peak_pm25_ug_m3": round(peak_pm25, 2),
                "inhaled_ug_pm25": round(inhaled_ug, 2),
                "who_daily_dose_pct": round(who_pct, 1),
                "source_type": route_source,
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[round(lon, 5), round(lat, 5)] for lon, lat in route.coordinates],
                },
                "sampled_points": sampled_payload,
            }
        )

    fastest_idx = min(
        range(len(evaluated)),
        key=lambda i: (evaluated[i]["_duration_s"], evaluated[i]["_distance_m"]),
    )
    cleanest_idx = min(
        range(len(evaluated)),
        key=lambda i: (evaluated[i]["_inhaled_ug"], evaluated[i]["_duration_s"]),
    )

    for idx, item in enumerate(evaluated):
        item["is_fastest"] = idx == fastest_idx
        item["is_cleanest"] = idx == cleanest_idx

    fastest = evaluated[fastest_idx]
    cleanest = evaluated[cleanest_idx]
    extra_duration_min = round(
        (cleanest["_duration_s"] - fastest["_duration_s"]) / 60.0,
        1,
    )
    if extra_duration_min == -0.0:
        extra_duration_min = 0.0

    fastest_inhaled = fastest["_inhaled_ug"]
    cleanest_inhaled = cleanest["_inhaled_ug"]
    if fastest_inhaled > 0.0:
        dose_reduction_pct = round(
            ((fastest_inhaled - cleanest_inhaled) / fastest_inhaled) * 100.0,
            1,
        )
    else:
        dose_reduction_pct = 0.0
    if dose_reduction_pct == -0.0:
        dose_reduction_pct = 0.0

    route_outputs = [
        {k: v for k, v in item.items() if not k.startswith("_")}
        for item in evaluated
    ]
    overall_source = _combine_route_source_types(
        [item["source_type"] for item in route_outputs]
    )

    response.headers["Cache-Control"] = "public, max-age=60, s-maxage=300"
    return {
        "origin": {"lat": round(origin_lat, 5), "lon": round(origin_lon, 5)},
        "destination": {"lat": round(dest_lat, 5), "lon": round(dest_lon, 5)},
        "mode": mode,
        "ventilation_l_min": TRAVEL_MODE_VENTILATION_L_MIN[mode],
        "who_daily_budget_ug": WHO_DAILY_INHALED_BUDGET_UG,
        "alternatives_available": len(route_outputs) > 1,
        "fastest_route_id": fastest["id"],
        "cleanest_route_id": cleanest["id"],
        "dose_reduction_pct": dose_reduction_pct,
        "extra_duration_min": extra_duration_min,
        "source_type": overall_source,
        "osrm_cache_hit": osrm_cache_hit,
        "attribution": (
            "Routing by OpenStreetMap / FOSSGIS (https://routing.openstreetmap.de) · "
            "Map corrections: https://www.openstreetmap.org/fixthemap"
        ),
        "attribution_url": "https://routing.openstreetmap.de",
        "map_fix_url": "https://www.openstreetmap.org/fixthemap",
        "routes": route_outputs,
    }


@router.get(
    "/api/v1/geocode",
    tags=["Clean-Air Routing"],
    summary="Global place-name search for routing endpoints",
    description=(
        "Proxies OpenStreetMap Photon place-name autocomplete with optional map-center "
        "bias, 24h SQLite WAL caching, singleflight coalescing, and per-IP rate limiting."
    ),
)
async def geocode_places(
    request: Request,
    response: Response,
    q: str = Query(..., max_length=256),
    lat: float | None = Query(default=None, ge=-90.0, le=90.0),
    lon: float | None = Query(default=None, ge=-180.0, le=180.0),
    limit: int = Query(default=5, ge=1, le=5),
) -> dict[str, Any]:
    _enforce_ip_rate_limit(
        geocode_rate_limiter,
        request,
        max_requests=settings.geocode_rate_limit_requests,
        window_seconds=settings.geocode_rate_limit_window_seconds,
        detail="Place search rate limit exceeded; retry shortly.",
    )

    cleaned_q = normalize_geocode_query(q)
    if len(cleaned_q) < 2 or len(cleaned_q) > 120:
        raise HTTPException(
            status_code=422,
            detail="Query parameter 'q' must be between 2 and 120 characters after trimming.",
        )

    if (lat is not None and not math.isfinite(lat)) or (
        lon is not None and not math.isfinite(lon)
    ):
        raise HTTPException(
            status_code=422,
            detail="Optional map bias coordinates must be finite numbers.",
        )

    try:
        places, cache_hit = await search_places(
            cleaned_q,
            bias_lat=lat,
            bias_lon=lon,
            limit=limit,
        )
    except GeocodeError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=str(exc),
            headers={"Cache-Control": "no-store"},
        ) from exc

    response.headers["Cache-Control"] = "public, max-age=300, s-maxage=1800"
    return {
        "query": cleaned_q,
        "cache_hit": cache_hit,
        "count": len(places),
        "results": [asdict(place) for place in places],
    }