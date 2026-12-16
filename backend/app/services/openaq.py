from __future__ import annotations

import asyncio
import json
import math
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from app.config import settings
from app.core.fusion import StationReading
from app.db import db_session

OPENAQ_LOCATIONS_URL = "https://api.openaq.org/v3/locations"
PM25_PARAMETER_ID = 2


def _readings_from_payload(payload: str) -> list[StationReading]:
    records = json.loads(payload)
    if not isinstance(records, list):
        return []
    now = datetime.now(UTC)
    readings: list[StationReading] = []
    for record in records:
        if not isinstance(record, dict):
            continue
        lat = float(record["lat"])
        lon = float(record["lon"])
        pm25 = float(record["pm25_ug_m3"])
        measured_at = datetime.fromisoformat(str(record["measured_at"]))
        if measured_at.tzinfo is None:
            measured_at = measured_at.replace(tzinfo=UTC)
        measured_at = measured_at.astimezone(UTC)
        age_hours = (now - measured_at).total_seconds() / 3600.0
        if (
            not math.isfinite(lat)
            or not math.isfinite(lon)
            or not math.isfinite(pm25)
            or not math.isfinite(age_hours)
            or pm25 < 0
            or age_hours < 0
        ):
            continue
        readings.append(
            StationReading(
                station_id=str(record["station_id"]),
                station_name=str(record["station_name"]),
                lat=lat,
                lon=lon,
                pm25_ug_m3=pm25,
                age_hours=age_hours,
            )
        )
    return readings


def _get_cached_readings(cache_key: str, cache_minutes: int) -> list[StationReading] | None:
    cutoff = datetime.now(UTC) - timedelta(minutes=cache_minutes)
    with db_session() as conn:
        row = conn.execute(
            "SELECT payload_json, fetched_at FROM openaq_station_cache "
            "WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
    if row is None:
        return None

    fetched_at = datetime.fromisoformat(row["fetched_at"])
    if fetched_at.tzinfo is None:
        fetched_at = fetched_at.replace(tzinfo=UTC)
    if fetched_at < cutoff:
        return None
    try:
        return _readings_from_payload(row["payload_json"])
    except (KeyError, TypeError, ValueError):
        return None


def _save_cached_readings(
    cache_key: str,
    lat: float,
    lon: float,
    readings: list[StationReading],
) -> None:
    now = datetime.now(UTC)
    payload = [
        {
            "station_id": reading.station_id,
            "station_name": reading.station_name,
            "lat": reading.lat,
            "lon": reading.lon,
            "pm25_ug_m3": reading.pm25_ug_m3,
            "measured_at": (now - timedelta(hours=reading.age_hours)).isoformat(),
        }
        for reading in readings
        if (
            math.isfinite(reading.lat)
            and math.isfinite(reading.lon)
            and math.isfinite(reading.pm25_ug_m3)
            and math.isfinite(reading.age_hours)
            and reading.pm25_ug_m3 >= 0
            and reading.age_hours >= 0
        )
    ]
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO openaq_station_cache (
                cache_key, lat, lon, payload_json, fetched_at
            )
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                lat = excluded.lat,
                lon = excluded.lon,
                payload_json = excluded.payload_json,
                fetched_at = excluded.fetched_at
            """,
            (
                cache_key,
                lat,
                lon,
                json.dumps(payload),
                now.isoformat(),
            ),
        )


def _pm25_sensor_ids(location: dict[str, Any]) -> set[str]:
    sensors = location.get("sensors")
    if not isinstance(sensors, list):
        return set()
    sensor_ids: set[str] = set()
    for sensor in sensors:
        if not isinstance(sensor, dict):
            continue
        parameter = sensor.get("parameter")
        if not isinstance(parameter, dict) or parameter.get("id") != PM25_PARAMETER_ID:
            continue
        sensor_id = sensor.get("id")
        if sensor_id is not None and not isinstance(sensor_id, bool):
            sensor_ids.add(str(sensor_id))
    return sensor_ids


def _location_reading(
    location: dict[str, Any],
    latest_payload: dict[str, Any],
    now: datetime,
) -> StationReading | None:
    coordinates = location.get("coordinates")
    results = latest_payload.get("results")
    if not isinstance(coordinates, dict) or not isinstance(results, list):
        return None
    pm25_sensor_ids = _pm25_sensor_ids(location)
    if not pm25_sensor_ids:
        return None
    location_id = location.get("id")
    name = location.get("name")
    latitude = coordinates.get("latitude")
    longitude = coordinates.get("longitude")
    if location_id is None or name is None or latitude is None or longitude is None:
        return None

    candidates: list[tuple[datetime, float]] = []
    for result in results:
        if not isinstance(result, dict):
            continue
        sensor_id = result.get("sensorsId")
        if (
            sensor_id is None
            or isinstance(sensor_id, bool)
            or str(sensor_id) not in pm25_sensor_ids
        ):
            continue

        value = result.get("value")
        if isinstance(value, bool) or value is None:
            continue
        date_time = result.get("datetime")
        timestamp = date_time.get("utc") if isinstance(date_time, dict) else date_time
        try:
            concentration = float(value)
            measured_at = datetime.fromisoformat(str(timestamp))
        except (TypeError, ValueError, OverflowError):
            continue
        if measured_at.tzinfo is None:
            measured_at = measured_at.replace(tzinfo=UTC)
        measured_at = measured_at.astimezone(UTC)
        if concentration < 0 or not math.isfinite(concentration) or measured_at > now:
            continue
        candidates.append((measured_at, concentration))

    if not candidates:
        return None
    measured_at, concentration = max(candidates, key=lambda item: item[0])
    try:
        station_lat, station_lon = float(latitude), float(longitude)
    except (TypeError, ValueError, OverflowError):
        return None
    if not (math.isfinite(station_lat) and math.isfinite(station_lon)):
        return None
    return StationReading(
        station_id=str(location_id),
        station_name=str(name),
        lat=station_lat,
        lon=station_lon,
        pm25_ug_m3=concentration,
        age_hours=(now - measured_at).total_seconds() / 3600.0,
    )


async def _fetch_from_api(
    lat: float,
    lon: float,
    *,
    radius_km: float,
    limit: int,
) -> list[StationReading]:
    params = {
        "coordinates": f"{lat},{lon}",
        "radius": min(max(round(radius_km * 1000), 1), 25000),
        "parameters_id": PM25_PARAMETER_ID,
        "limit": limit,
    }
    headers = {"X-API-Key": settings.openaq_api_key}
    semaphore = asyncio.Semaphore(5)
    async with httpx.AsyncClient(timeout=15.0) as client:
        response = await client.get(
            OPENAQ_LOCATIONS_URL,
            params=params,
            headers=headers,
        )
        response.raise_for_status()
        payload = response.json()
        locations = payload.get("results") if isinstance(payload, dict) else None
        if not isinstance(locations, list):
            return []

        async def fetch_latest(location: Any) -> StationReading | None:
            if not isinstance(location, dict) or location.get("id") is None:
                return None
            async with semaphore:
                try:
                    latest_response = await client.get(
                        f"{OPENAQ_LOCATIONS_URL}/{location['id']}/latest",
                        headers=headers,
                    )
                    latest_response.raise_for_status()
                    latest_payload = latest_response.json()
                except (httpx.HTTPError, ValueError):
                    return None
            if not isinstance(latest_payload, dict):
                return None
            return _location_reading(location, latest_payload, datetime.now(UTC))

        readings = await asyncio.gather(
            *(fetch_latest(item) for item in locations),
            return_exceptions=True,
        )
    return [reading for reading in readings if isinstance(reading, StationReading)]


async def fetch_nearby_pm25_stations(
    lat: float,
    lon: float,
    *,
    radius_km: float = 25.0,
    limit: int = 25,
    cache_minutes: int = 15,
) -> list[StationReading]:
    if not settings.openaq_api_key:
        return []

    rounded_lat, rounded_lon = round(lat, 3), round(lon, 3)
    radius = min(max(round(radius_km * 1000), 1), 25000)
    cache_key = f"openaq:{rounded_lat}:{rounded_lon}:{radius}:{limit}"
    cached = _get_cached_readings(cache_key, cache_minutes)
    if cached is not None:
        return cached

    try:
        readings = await _fetch_from_api(
            rounded_lat,
            rounded_lon,
            radius_km=radius / 1000.0,
            limit=limit,
        )
    except (httpx.HTTPError, ValueError, TypeError, KeyError):
        return []

    _save_cached_readings(cache_key, rounded_lat, rounded_lon, readings)
    return readings
