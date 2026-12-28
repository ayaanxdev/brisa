from __future__ import annotations

import csv
import io
import json
import math
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from app.config import settings
from app.core.singleflight import singleflight
from app.db import db_session, grid_cell, prune_expired_cache_rows

FIRMS_AREA_CSV_URL = "https://firms.modaps.eosdis.nasa.gov/api/area/csv/{map_key}/VIIRS_NOAA20_NRT/{bbox}/{days}"
DEFAULT_HOTSPOTS_DAYS = 2


def _round_coord(val: float) -> float:
    return round(val, 2) + 0.0


def _bbox_from_radius(lat: float, lon: float, radius_km: float) -> tuple[float, float, float, float]:
    """Compute bounding box (west, south, east, north) from center point and radius in km."""
    lat_deg_per_km = 1.0 / 111.0
    lon_deg_per_km = 1.0 / (111.0 * math.cos(math.radians(lat)))
    dlat = radius_km * lat_deg_per_km
    dlon = radius_km * lon_deg_per_km
    west = lon - dlon
    south = lat - dlat
    east = lon + dlon
    north = lat + dlat
    return west, south, east, north


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Calculate distance between two points in km using Haversine formula."""
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    a = min(1.0, max(0.0, a))
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compass bearing in degrees (0=N, 90=E) from point 1 toward point 2."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360.0) % 360.0


def angular_diff_deg(a: float, b: float) -> float:
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _get_cached_payload(cache_key: str, max_age_minutes: int) -> list[dict[str, Any]] | None:
    cutoff = datetime.now(UTC) - timedelta(minutes=max_age_minutes)
    with db_session() as conn:
        row = conn.execute(
            "SELECT payload_json, fetched_at FROM firms_hotspot_cache WHERE cache_key = ?",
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
    payload: list[dict[str, Any]],
    *,
    max_age_minutes: int = 30,
) -> None:
    now_dt = datetime.now(UTC)
    now = now_dt.isoformat()
    encoded = json.dumps(payload)
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO firms_hotspot_cache (cache_key, lat, lon, payload_json, fetched_at)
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
            "firms_hotspot_cache",
            max_age_minutes=max_age_minutes,
            now=now_dt,
        )


def _is_upwind(
    target_lat: float,
    target_lon: float,
    hotspot_lat: float,
    hotspot_lon: float,
    wind_from_deg: float | None,
) -> bool:
    """Return True if hotspot is upwind of target (i.e., wind blows from hotspot toward target)."""
    if wind_from_deg is None:
        return False
    bearing_to_hotspot = bearing_deg(target_lat, target_lon, hotspot_lat, hotspot_lon)
    diff = angular_diff_deg(bearing_to_hotspot, wind_from_deg)
    return diff <= 90.0


def _optional_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return result if math.isfinite(result) else None


def _parse_hotspots(
    payload: str,
    *,
    lat: float,
    lon: float,
    radius_km: float,
) -> list[dict[str, Any]]:
    reader = csv.DictReader(io.StringIO(payload))
    if reader.fieldnames is None:
        raise ValueError("Malformed FIRMS CSV payload: missing CSV header")
    fieldnames = {name.strip().lower() for name in reader.fieldnames if name}
    if not {"latitude", "longitude"}.issubset(fieldnames):
        raise ValueError(
            "Malformed FIRMS CSV payload: missing latitude/longitude columns"
        )

    hotspots: list[dict[str, Any]] = []
    for row in reader:
        if not row:
            continue
        normalized = {
            key.strip().lower(): value.strip() if value else ""
            for key, value in row.items()
            if key
        }
        hotspot_lat = _optional_float(normalized.get("latitude"))
        hotspot_lon = _optional_float(normalized.get("longitude"))
        if hotspot_lat is None or hotspot_lon is None:
            continue
        distance = haversine_km(lat, lon, hotspot_lat, hotspot_lon)
        if distance > radius_km:
            continue

        brightness = _optional_float(
            normalized.get("bright_ti4") or normalized.get("brightness")
        )
        frp = _optional_float(normalized.get("frp"))
        hotspots.append(
            {
                "longitude": hotspot_lon,
                "latitude": hotspot_lat,
                "brightness": brightness,
                "frp": frp,
                "confidence": normalized.get("confidence"),
                "acq_date": normalized.get("acq_date"),
                "acq_time": normalized.get("acq_time"),
                "satellite": normalized.get("satellite"),
                "distance_km": round(distance, 2),
                "bearing_from_target_deg": round(
                    bearing_deg(lat, lon, hotspot_lat, hotspot_lon), 1
                ),
                "is_upwind": False,
            }
        )
    return sorted(hotspots, key=lambda hotspot: hotspot["distance_km"])


async def _fetch_from_api(
    lat: float,
    lon: float,
    *,
    radius_km: float,
    days: int,
) -> list[dict[str, Any]]:
    west, south, east, north = _bbox_from_radius(lat, lon, radius_km)
    bbox = f"{west:.4f},{south:.4f},{east:.4f},{north:.4f}"
    url = FIRMS_AREA_CSV_URL.format(
        map_key=settings.nasa_firms_map_key,
        bbox=bbox,
        days=days,
    )
    async with httpx.AsyncClient(timeout=20.0) as client:
        response = await client.get(url)
        response.raise_for_status()
    return _parse_hotspots(response.text, lat=lat, lon=lon, radius_km=radius_km)


def _project_hotspots_for_target(
    hotspots: list[dict[str, Any]],
    *,
    lat: float,
    lon: float,
    radius_km: float,
) -> list[dict[str, Any]]:
    projected: list[dict[str, Any]] = []
    for item in hotspots:
        hotspot_lat = _optional_float(item.get("latitude"))
        hotspot_lon = _optional_float(item.get("longitude"))
        if hotspot_lat is None or hotspot_lon is None:
            continue
        distance = haversine_km(lat, lon, hotspot_lat, hotspot_lon)
        if distance > radius_km:
            continue
        projected.append(
            {
                **item,
                "distance_km": round(distance, 2),
                "bearing_from_target_deg": round(
                    bearing_deg(lat, lon, hotspot_lat, hotspot_lon), 1
                ),
                "is_upwind": False,
            }
        )
    return sorted(projected, key=lambda hotspot: hotspot["distance_km"])


async def fetch_nearby_hotspots(
    lat: float,
    lon: float,
    *,
    radius_km: float = 50.0,
    days: int = DEFAULT_HOTSPOTS_DAYS,
    cache_minutes: int = 30,
) -> list[dict[str, Any]]:
    if not settings.nasa_firms_map_key:
        return []

    target_lat, target_lon = grid_cell(lat, lon)
    radius_bucket = math.ceil(radius_km)
    superset_radius_km = float(radius_bucket + 2)
    cache_key = f"firms:{target_lat:.2f}:{target_lon:.2f}:{radius_bucket}:{days}"
    try:
        hotspots = _get_cached_payload(cache_key, cache_minutes)
    except (ValueError, TypeError):
        hotspots = None

    if hotspots is None:
        async def _fetch_and_cache() -> list[dict[str, Any]] | None:
            try:
                rechecked = _get_cached_payload(cache_key, cache_minutes)
            except (ValueError, TypeError):
                rechecked = None
            if rechecked is not None:
                return rechecked
            try:
                fetched = await _fetch_from_api(
                    target_lat,
                    target_lon,
                    radius_km=superset_radius_km,
                    days=days,
                )
            except (httpx.HTTPError, csv.Error, ValueError, TypeError):
                return None
            _save_cached_payload(
                cache_key,
                target_lat,
                target_lon,
                fetched,
                max_age_minutes=cache_minutes,
            )
            return fetched

        hotspots = await singleflight.do(
            (f"firms:{radius_bucket}:{days}", (target_lat, target_lon)),
            _fetch_and_cache,
        )
        if hotspots is None:
            return []

    return _project_hotspots_for_target(
        hotspots,
        lat=lat,
        lon=lon,
        radius_km=radius_km,
    )


def summarize_hotspots_with_wind(
    hotspots: list[dict[str, Any]],
    *,
    lat: float,
    lon: float,
    wind_from_deg: float | None = None,
) -> dict[str, Any]:
    """Compute upwind flags and summary metrics for a list of projected hotspots."""
    annotated: list[dict[str, Any]] = []
    for h in hotspots:
        is_upwind = (
            _is_upwind(lat, lon, h["latitude"], h["longitude"], wind_from_deg)
            if wind_from_deg is not None
            else False
        )
        annotated.append({**h, "is_upwind": is_upwind})

    upwind_count = sum(1 for h in annotated if h.get("is_upwind"))
    nearest_km = annotated[0]["distance_km"] if annotated else None
    frp_values = [h["frp"] for h in annotated if h["frp"] is not None]
    max_frp = max(frp_values) if frp_values else None

    return {
        "count_50km": len(annotated),
        "upwind_count": upwind_count,
        "nearest_km": round(nearest_km, 2) if nearest_km is not None else None,
        "max_frp_mw": round(max_frp, 1) if max_frp is not None else None,
        "hotspots": annotated,
    }


async def fetch_nearby_hotspots_with_wind(
    lat: float,
    lon: float,
    *,
    radius_km: float = 50.0,
    days: int = DEFAULT_HOTSPOTS_DAYS,
    cache_minutes: int = 30,
    wind_from_deg: float | None = None,
) -> dict[str, Any]:
    """
    Fetch hotspots and compute upwind flag using wind direction.
    Returns summary dict with count, upwind_count, nearest_km, max_frp_mw.
    """
    hotspots = await fetch_nearby_hotspots(
        lat, lon, radius_km=radius_km, days=days, cache_minutes=cache_minutes
    )
    return summarize_hotspots_with_wind(
        hotspots,
        lat=lat,
        lon=lon,
        wind_from_deg=wind_from_deg,
    )