from __future__ import annotations

import math
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Query

from app.core.aqi import compute_dual_aqi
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