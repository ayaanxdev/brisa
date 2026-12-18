from __future__ import annotations

import asyncio
import json
import math
from datetime import UTC, datetime, timedelta, timezone
from typing import Any

import httpx

from app.core.singleflight import singleflight
from app.db import db_session, grid_cell, prune_expired_cache_rows

AIR_QUALITY_URL = "https://air-quality-api.open-meteo.com/v1/air-quality"
WEATHER_URL = "https://api.open-meteo.com/v1/forecast"


def _round_coord(val: float) -> float:
    return round(val, 2) + 0.0


def _safe_float(value: Any, *, allow_negative: bool = False) -> float | None:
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


def _parse_iso_dt(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        return datetime.fromisoformat(raw.strip())
    except ValueError:
        return None


def extract_six_pollutants(
    bundle: dict[str, Any],
    *,
    fused_pm25: float | None = None,
) -> dict[str, float | None]:
    """Build the 6-pollutant snapshot from Open-Meteo air_quality.current."""
    air_quality = bundle.get("air_quality")
    air_current = (
        air_quality.get("current")
        if isinstance(air_quality, dict) and isinstance(air_quality.get("current"), dict)
        else {}
    )
    pm25_raw = _safe_float(air_current.get("pm2_5"))
    pm25 = fused_pm25 if fused_pm25 is not None else pm25_raw
    pm10 = _safe_float(air_current.get("pm10"))
    o3 = _safe_float(air_current.get("ozone"))
    no2 = _safe_float(air_current.get("nitrogen_dioxide"))
    so2 = _safe_float(air_current.get("sulphur_dioxide"))
    co_ug = _safe_float(air_current.get("carbon_monoxide"))

    return {
        "pm25_ug_m3": round(pm25, 2) if pm25 is not None else None,
        "pm10_ug_m3": round(pm10, 1) if pm10 is not None else None,
        "o3_ug_m3": round(o3, 1) if o3 is not None else None,
        "no2_ug_m3": round(no2, 1) if no2 is not None else None,
        "so2_ug_m3": round(so2, 1) if so2 is not None else None,
        "co_mg_m3": round(co_ug / 1000.0, 3) if co_ug is not None else None,
    }


def _utc_now() -> datetime:
    return datetime.now(UTC)


def extract_pm25_trend_and_cleanest_window(
    bundle: dict[str, Any],
    *,
    now_utc: datetime | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """
    Slice up to 48 hourly PM2.5 trend points (24h past + 24h forecast around now)
    and compute the lowest rolling 2-hour PM2.5 window finishing within the next 24 hours.
    """
    air_quality = bundle.get("air_quality")
    if not isinstance(air_quality, dict):
        return [], None
    hourly = air_quality.get("hourly")
    if not isinstance(hourly, dict):
        return [], None

    raw_times = hourly.get("time")
    raw_pm25 = hourly.get("pm2_5")
    if not isinstance(raw_times, list) or not isinstance(raw_pm25, list):
        return [], None

    entries: list[tuple[str, datetime, float | None]] = []
    for raw_t, raw_v in zip(raw_times, raw_pm25, strict=False):
        dt = _parse_iso_dt(raw_t)
        if dt is None or not isinstance(raw_t, str):
            continue
        entries.append((raw_t, dt, _safe_float(raw_v)))

    if not entries:
        return [], None

    # Convert the live request clock into the provider's local time basis via utc_offset_seconds
    # so cached Open-Meteo payloads still advance now_idx and hours_ahead across hour boundaries.
    offset_raw = air_quality.get("utc_offset_seconds", 0)
    offset_sec = (
        int(offset_raw)
        if isinstance(offset_raw, (int, float))
        and not isinstance(offset_raw, bool)
        and math.isfinite(offset_raw)
        else 0
    )
    clock_utc = now_utc if now_utc is not None else _utc_now()
    if clock_utc.tzinfo is None:
        clock_utc = clock_utc.replace(tzinfo=UTC)
    else:
        clock_utc = clock_utc.astimezone(UTC)

    local_now = clock_utc + timedelta(seconds=offset_sec)
    first_tz = entries[0][1].tzinfo
    if first_tz is None:
        now_ref = local_now.replace(tzinfo=None)
    else:
        now_ref = clock_utc.astimezone(timezone(timedelta(seconds=offset_sec)))

    now_idx = 0
    for idx, (_, dt, _) in enumerate(entries):
        if dt <= now_ref:
            now_idx = idx
        else:
            break

    start_idx = max(0, now_idx - 23)
    end_idx = min(len(entries), start_idx + 48)
    if end_idx - start_idx < 48 and start_idx > 0:
        start_idx = max(0, end_idx - 48)

    trend_48h: list[dict[str, Any]] = []
    for idx in range(start_idx, end_idx):
        time_str, _, val = entries[idx]
        if val is None:
            continue
        trend_48h.append(
            {
                "time": time_str,
                "pm25_ug_m3": round(val, 1),
                "is_forecast": idx > now_idx,
            }
        )

    anchor_dt = min(entries[now_idx][1], now_ref)
    horizon_end = anchor_dt + timedelta(hours=24)

    best_idx: int | None = None
    best_avg = math.inf
    for idx in range(now_idx, len(entries) - 1):
        _, dt1, v1 = entries[idx]
        _, dt2, v2 = entries[idx + 1]
        candidate_end = dt2 + timedelta(hours=1)
        if candidate_end > horizon_end:
            break
        if v1 is None or v2 is None:
            continue
        gap_seconds = (dt2 - dt1).total_seconds()
        if not (3000 <= gap_seconds <= 4200):
            continue
        avg = (v1 + v2) / 2.0
        if avg < best_avg:
            best_avg = avg
            best_idx = idx

    cleanest_window: dict[str, Any] | None = None
    if best_idx is not None:
        end_dt = entries[best_idx + 1][1] + timedelta(hours=1)
        hours_ahead = max(
            0,
            round((entries[best_idx][1] - anchor_dt).total_seconds() / 3600.0),
        )
        cleanest_window = {
            "start_time": entries[best_idx][0],
            "end_time": end_dt.isoformat(timespec="minutes"),
            "avg_pm25_ug_m3": round(best_avg, 1),
            "hours_ahead": hours_ahead,
        }

    return trend_48h, cleanest_window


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
    *,
    max_age_minutes: int = 20,
) -> None:
    now_dt = datetime.now(UTC)
    now = now_dt.isoformat()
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
        prune_expired_cache_rows(
            conn,
            "open_meteo_snapshots",
            max_age_minutes=max_age_minutes,
            now=now_dt,
        )


def get_cached_open_meteo_bundle(
    lat: float,
    lon: float,
    *,
    cache_minutes: int = 20,
) -> dict[str, Any] | None:
    """Return a fresh cached Open-Meteo bundle for the 2-decimal cell, if present."""
    r_lat, r_lon = grid_cell(lat, lon)
    cache_key = f"om:{r_lat:.2f}:{r_lon:.2f}"
    cached = _get_cached_payload(cache_key, cache_minutes)
    if cached is not None:
        return {**cached, "cache_hit": True}
    return None


def has_cached_open_meteo(
    lat: float,
    lon: float,
    *,
    cache_minutes: int = 20,
) -> bool:
    """Return True if the 2-decimal grid cell already has a fresh SQLite snapshot."""
    return get_cached_open_meteo_bundle(lat, lon, cache_minutes=cache_minutes) is not None


async def fetch_open_meteo_bundle(
    lat: float,
    lon: float,
    *,
    cache_minutes: int = 20,
) -> dict[str, Any]:
    r_lat, r_lon = grid_cell(lat, lon)
    cache_key = f"om:{r_lat:.2f}:{r_lon:.2f}"

    cached = _get_cached_payload(cache_key, cache_minutes)
    if cached is not None:
        return {**cached, "cache_hit": True}

    async def _fetch_and_cache() -> dict[str, Any]:
        rechecked = _get_cached_payload(cache_key, cache_minutes)
        if rechecked is not None:
            return rechecked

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

        fetched: dict[str, Any] = {
            "lat": r_lat,
            "lon": r_lon,
            "fetched_at": datetime.now(UTC).isoformat(),
            "air_quality": aq_resp.json(),
            "weather": wx_resp.json(),
        }
        _save_cached_payload(
            cache_key,
            r_lat,
            r_lon,
            fetched,
            max_age_minutes=cache_minutes,
        )
        return fetched

    bundle = await singleflight.do(("open_meteo", (r_lat, r_lon)), _fetch_and_cache)
    return {**bundle, "cache_hit": False}
