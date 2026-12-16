from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from app.db import db_session

AIR_QUALITY_URL = "https://air-quality-api.open-meteo.com/v1/air-quality"
WEATHER_URL = "https://api.open-meteo.com/v1/forecast"


def _round_coord(val: float) -> float:
    return round(val, 3)


def _get_cached_payload(cache_key: str, max_age_minutes: int) -> dict[str, Any] | None:
    cutoff = datetime.now(UTC) - timedelta(minutes=max_age_minutes)
    with db_session() as conn:
        row = conn.execute(
            "SELECT payload_json, fetched_at FROM open_meteo_snapshots "
            "WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
        if row is not None:
            fetched_at = datetime.fromisoformat(row["fetched_at"])
            if fetched_at.tzinfo is None:
                fetched_at = fetched_at.replace(tzinfo=UTC)
            if fetched_at >= cutoff:
                return json.loads(row["payload_json"])
    return None


def _save_cached_payload(
    cache_key: str,
    lat: float,
    lon: float,
    payload: dict[str, Any],
) -> None:
    now = datetime.now(UTC).isoformat()
    encoded = json.dumps(payload)
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO open_meteo_snapshots (
                cache_key, lat, lon, payload_json, fetched_at
            )
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                lat = excluded.lat,
                lon = excluded.lon,
                payload_json = excluded.payload_json,
                fetched_at = excluded.fetched_at
            """,
            (cache_key, lat, lon, encoded, now),
        )


async def fetch_open_meteo_bundle(
    lat: float,
    lon: float,
    *,
    cache_minutes: int = 20,
) -> dict[str, Any]:
    r_lat, r_lon = _round_coord(lat), _round_coord(lon)
    cache_key = f"om:{r_lat}:{r_lon}"

    cached = _get_cached_payload(cache_key, cache_minutes)
    if cached is not None:
        return {**cached, "cache_hit": True}

    aq_params = {
        "latitude": r_lat,
        "longitude": r_lon,
        "current": "pm2_5,pm10,nitrogen_dioxide,ozone,sulphur_dioxide,carbon_monoxide",
        "hourly": "pm2_5,pm10,nitrogen_dioxide,ozone",
        "past_days": 2,
        "forecast_days": 5,
        "timezone": "auto",
    }
    wx_params = {
        "latitude": r_lat,
        "longitude": r_lon,
        "current": (
            "temperature_2m,relative_humidity_2m,precipitation,"
            "wind_speed_10m,wind_direction_10m"
        ),
        "hourly": (
            "temperature_2m,precipitation,wind_speed_10m,"
            "wind_direction_10m,boundary_layer_height"
        ),
        "wind_speed_unit": "ms",
        "past_days": 2,
        "forecast_days": 5,
        "timezone": "auto",
    }

    async with httpx.AsyncClient(timeout=20.0) as client:
        aq_resp, wx_resp = await asyncio.gather(
            client.get(AIR_QUALITY_URL, params=aq_params),
            client.get(WEATHER_URL, params=wx_params),
        )
        aq_resp.raise_for_status()
        wx_resp.raise_for_status()

    bundle: dict[str, Any] = {
        "lat": r_lat,
        "lon": r_lon,
        "fetched_at": datetime.now(UTC).isoformat(),
        "air_quality": aq_resp.json(),
        "weather": wx_resp.json(),
    }
    _save_cached_payload(cache_key, r_lat, r_lon, bundle)
    return {**bundle, "cache_hit": False}
