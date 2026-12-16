from __future__ import annotations

import math
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field, model_validator

from app.core.aqi import compute_dual_aqi
from app.core.claimguard import (
    FactGraph,
    FallbackReason,
    GenerationMode,
    LanguageCode,
    generate_advisory,
)
from app.core.fusion import fuse_station_readings
from app.services.firms import fetch_nearby_hotspots, fetch_nearby_hotspots_with_wind
from app.services.open_meteo import fetch_open_meteo_bundle
from app.services.openaq import fetch_nearby_pm25_stations

router = APIRouter()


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


@router.get("/api/v1/health")
async def health() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "brisa-backend",
        "phase": "phase-1",
    }


@router.get("/api/v1/air/current")
async def get_current_air(
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
) -> dict[str, Any]:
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

    return {
        "coordinates": {"lat": lat, "lon": lon},
        "source_type": fusion.source_type,
        "cache_hit": bool(bundle.get("cache_hit", False)),
        "pm25_ug_m3": fusion.fused_pm25,
        "pm25_uncertainty_ug_m3": fusion.uncertainty_pm25,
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


@router.get("/api/v1/hotspots")
async def get_hotspots(
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    radius_km: float = Query(50.0, ge=1.0, le=200.0),
    days: int = Query(2, ge=1, le=10),
) -> dict[str, Any]:
    hotspots = await fetch_nearby_hotspots(lat, lon, radius_km=radius_km, days=days)
    return {
        "coordinates": {"lat": lat, "lon": lon},
        "radius_km": radius_km,
        "days": days,
        "count": len(hotspots),
        "hotspots": hotspots,
    }


class AdvisoryRequest(BaseModel):
    language: LanguageCode = "en"
    pm25_ug_m3: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    india_naqi: int | None = Field(default=None, ge=0, le=500)
    india_category: str | None = None
    us_epa_aqi: int | None = Field(default=None, ge=0, le=500)
    us_category: str | None = None
    wind_speed_ms: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    wind_direction_deg: float | None = Field(
        default=None, ge=0.0, le=360.0, allow_inf_nan=False
    )
    upwind_hotspot_count: int | None = Field(default=None, ge=0)
    active_station_count: int | None = Field(default=None, ge=0)
    is_regional_estimate: bool | None = None

    # Optional nested /api/v1/air/current fields
    source_type: str | None = None
    wind: dict[str, Any] | None = None
    aqi: dict[str, Any] | None = None
    provenance: dict[str, Any] | None = None
    thermal_hotspots: dict[str, Any] | None = None
    reading: dict[str, Any] | None = None

    def _nested_sources(self) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
        src = self.reading if isinstance(self.reading, dict) else {}
        aqi_block = self.aqi if isinstance(self.aqi, dict) else src.get("aqi")
        aqi_dict = aqi_block if isinstance(aqi_block, dict) else {}
        wind_block = self.wind if isinstance(self.wind, dict) else src.get("wind")
        wind_dict = wind_block if isinstance(wind_block, dict) else {}
        prov_block = (
            self.provenance
            if isinstance(self.provenance, dict)
            else src.get("provenance")
        )
        prov_dict = prov_block if isinstance(prov_block, dict) else {}
        hotspot_block = (
            self.thermal_hotspots
            if isinstance(self.thermal_hotspots, dict)
            else src.get("thermal_hotspots")
        )
        hotspot_dict = hotspot_block if isinstance(hotspot_block, dict) else {}
        return src, aqi_dict, wind_dict, prov_dict, hotspot_dict

    @model_validator(mode="after")
    def _validate_nested_bounds(self) -> AdvisoryRequest:
        src, aqi_dict, wind_dict, _, hotspot_dict = self._nested_sources()
        if "pm25_ug_m3" in src:
            _validate_float_bound(src.get("pm25_ug_m3"), "pm25_ug_m3", ge=0.0)
        if "india_naqi" in aqi_dict:
            _validate_int_bound(aqi_dict.get("india_naqi"), "india_naqi", ge=0, le=500)
        if "us_epa_aqi" in aqi_dict:
            _validate_int_bound(aqi_dict.get("us_epa_aqi"), "us_epa_aqi", ge=0, le=500)
        if "speed_ms" in wind_dict:
            _validate_float_bound(wind_dict.get("speed_ms"), "wind.speed_ms", ge=0.0)
        if "from_deg" in wind_dict:
            _validate_float_bound(
                wind_dict.get("from_deg"), "wind.from_deg", ge=0.0, le=360.0
            )
        if "upwind_count" in hotspot_dict:
            _validate_int_bound(
                hotspot_dict.get("upwind_count"),
                "thermal_hotspots.upwind_count",
                ge=0,
            )
        return self

    def to_fact_graph(self) -> FactGraph:
        src, aqi_dict, wind_dict, prov_dict, hotspot_dict = self._nested_sources()

        pm25 = (
            self.pm25_ug_m3
            if self.pm25_ug_m3 is not None
            else _validate_float_bound(src.get("pm25_ug_m3"), "pm25_ug_m3", ge=0.0)
        )
        india_naqi = (
            self.india_naqi
            if self.india_naqi is not None
            else _validate_int_bound(aqi_dict.get("india_naqi"), "india_naqi", ge=0, le=500)
        )
        india_category = (
            self.india_category
            if self.india_category is not None
            else _optional_str(aqi_dict.get("india_category"))
        )
        us_epa_aqi = (
            self.us_epa_aqi
            if self.us_epa_aqi is not None
            else _validate_int_bound(aqi_dict.get("us_epa_aqi"), "us_epa_aqi", ge=0, le=500)
        )
        us_category = (
            self.us_category
            if self.us_category is not None
            else _optional_str(
                aqi_dict.get("us_category") or aqi_dict.get("us_epa_category")
            )
        )
        wind_speed = (
            self.wind_speed_ms
            if self.wind_speed_ms is not None
            else _validate_float_bound(wind_dict.get("speed_ms"), "wind.speed_ms", ge=0.0)
        )
        wind_dir = (
            self.wind_direction_deg
            if self.wind_direction_deg is not None
            else _validate_float_bound(
                wind_dict.get("from_deg"), "wind.from_deg", ge=0.0, le=360.0
            )
        )

        used_stations = prov_dict.get("used_stations")
        derived_stations = len(used_stations) if isinstance(used_stations, list) else 0
        active_stations = (
            self.active_station_count
            if self.active_station_count is not None
            else derived_stations
        )

        derived_upwind = _validate_int_bound(
            hotspot_dict.get("upwind_count"),
            "thermal_hotspots.upwind_count",
            ge=0,
        )
        upwind_hotspots = (
            self.upwind_hotspot_count
            if self.upwind_hotspot_count is not None
            else (derived_upwind if derived_upwind is not None else 0)
        )

        source_type = self.source_type or _optional_str(src.get("source_type"))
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


def _validate_float_bound(
    value: Any,
    field_name: str,
    *,
    ge: float = 0.0,
    le: float | None = None,
) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise TypeError(f"{field_name} must be a finite number")
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f"{field_name} must be a finite number") from exc
    if not math.isfinite(result):
        raise ValueError(f"{field_name} must be finite")
    if result < ge:
        raise ValueError(f"{field_name} must be >= {ge}")
    if le is not None and result > le:
        raise ValueError(f"{field_name} must be <= {le}")
    return result


def _validate_int_bound(
    value: Any,
    field_name: str,
    *,
    ge: int = 0,
    le: int | None = None,
) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"{field_name} must be an integer")
    if value < ge:
        raise ValueError(f"{field_name} must be >= {ge}")
    if le is not None and value > le:
        raise ValueError(f"{field_name} must be <= {le}")
    return value


def _optional_str(value: Any) -> str | None:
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


@router.post("/api/v1/air/advisory", response_model=AdvisoryResponse)
async def post_air_advisory(payload: AdvisoryRequest) -> AdvisoryResponse:
    result = await generate_advisory(payload.to_fact_graph(), payload.language)
    return AdvisoryResponse(**asdict(result))