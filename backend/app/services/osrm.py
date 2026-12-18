from __future__ import annotations

import asyncio
import json
import math
import time
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import httpx

from app.config import settings
from app.core.fusion import haversine_km
from app.core.singleflight import singleflight
from app.db import db_session, grid_cell, prune_expired_cache_rows

TravelMode = Literal["foot", "bike"]

MAX_ROUTE_ALTERNATIVES = 3

# Mirrored from frontend/src/lib/exposurePhysics.ts so corridor dose numbers match UI simulator.
TRAVEL_MODE_VENTILATION_L_MIN: dict[TravelMode, float] = {
    "foot": 22.0,  # ACTIVITY_VENTILATION_L_MIN.walking
    "bike": 55.0,  # ACTIVITY_VENTILATION_L_MIN.running ("Run/Cycle")
}
WHO_DAILY_INHALED_BUDGET_UG = 300.0  # Modeled 24h Reference (WHO 15 ug/m3 * assumed 20 m3/day)

_throttle_lock = asyncio.Lock()
_last_request_monotonic: float | None = None


class OsrmRoutingError(Exception):
    """Typed, user-safe error raised when OSRM routing fails or returns invalid data."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 503,
        reason: str = "upstream_error",
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.reason = reason


@dataclass(frozen=True)
class OsrmRoute:
    distance_m: float
    duration_s: float
    coordinates: list[tuple[float, float]]  # GeoJSON [lon, lat] order


def _round_osrm_coord(value: float) -> float:
    return round(value, 5) + 0.0


def osrm_cache_key(
    mode: TravelMode,
    origin_lat: float,
    origin_lon: float,
    dest_lat: float,
    dest_lon: float,
) -> str:
    o_lat = _round_osrm_coord(origin_lat)
    o_lon = _round_osrm_coord(origin_lon)
    d_lat = _round_osrm_coord(dest_lat)
    d_lon = _round_osrm_coord(dest_lon)
    return f"osrm:{mode}:{o_lat:.5f},{o_lon:.5f}:{d_lat:.5f},{d_lon:.5f}"


def _build_osrm_url(
    mode: TravelMode,
    origin_lat: float,
    origin_lon: float,
    dest_lat: float,
    dest_lon: float,
) -> str:
    base = (
        settings.osrm_foot_base_url
        if mode == "foot"
        else settings.osrm_bike_base_url
    ).rstrip("/")
    o_lat = _round_osrm_coord(origin_lat)
    o_lon = _round_osrm_coord(origin_lon)
    d_lat = _round_osrm_coord(dest_lat)
    d_lon = _round_osrm_coord(dest_lon)
    return (
        f"{base}/route/v1/{mode}/"
        f"{o_lon:.5f},{o_lat:.5f};{d_lon:.5f},{d_lat:.5f}"
    )


def _is_finite_number(value: Any) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, (int, float))
        and math.isfinite(float(value))
    )


def parse_osrm_routes(payload: Any) -> list[OsrmRoute]:
    """Strictly validate an OSRM JSON payload and cap distinct routes at 3."""
    if not isinstance(payload, dict):
        raise OsrmRoutingError(
            "Routing service returned a malformed response.",
            status_code=502,
            reason="invalid_response",
        )
    code = payload.get("code")
    if not isinstance(code, str):
        raise OsrmRoutingError(
            "Routing service returned a malformed response.",
            status_code=502,
            reason="invalid_response",
        )
    if code != "Ok":
        if code in {"NoRoute", "NoSegment"}:
            raise OsrmRoutingError(
                "No pedestrian or cycling route found between these coordinates.",
                status_code=422,
                reason="no_route",
            )
        raise OsrmRoutingError(
            "Routing service could not compute a route.",
            status_code=502,
            reason="invalid_response",
        )

    raw_routes = payload.get("routes")
    if not isinstance(raw_routes, list) or not raw_routes:
        raise OsrmRoutingError(
            "Routing service returned no routes.",
            status_code=502,
            reason="invalid_response",
        )

    parsed: list[OsrmRoute] = []
    seen_signatures: set[tuple[Any, ...]] = set()

    for item in raw_routes:
        if not isinstance(item, dict):
            raise OsrmRoutingError(
                "Routing service returned an invalid route entry.",
                status_code=502,
                reason="invalid_response",
            )
        distance = item.get("distance")
        duration = item.get("duration")
        if (
            not _is_finite_number(distance)
            or not _is_finite_number(duration)
            or float(distance) <= 0.0
            or float(duration) <= 0.0
        ):
            raise OsrmRoutingError(
                "Routing service returned invalid route distance or duration.",
                status_code=502,
                reason="invalid_response",
            )

        geometry = item.get("geometry")
        if not isinstance(geometry, dict) or geometry.get("type") != "LineString":
            raise OsrmRoutingError(
                "Routing service returned invalid route geometry.",
                status_code=502,
                reason="invalid_response",
            )
        raw_coords = geometry.get("coordinates")
        if not isinstance(raw_coords, list) or len(raw_coords) < 2:
            raise OsrmRoutingError(
                "Routing service returned an empty route geometry.",
                status_code=502,
                reason="invalid_response",
            )

        coords: list[tuple[float, float]] = []
        for pt in raw_coords:
            if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                raise OsrmRoutingError(
                    "Routing service returned invalid route coordinates.",
                    status_code=502,
                    reason="invalid_response",
                )
            lon_raw, lat_raw = pt[0], pt[1]
            if not _is_finite_number(lon_raw) or not _is_finite_number(lat_raw):
                raise OsrmRoutingError(
                    "Routing service returned non-finite route coordinates.",
                    status_code=502,
                    reason="invalid_response",
                )
            lon_f, lat_f = float(lon_raw), float(lat_raw)
            if not (-180.0 <= lon_f <= 180.0 and -90.0 <= lat_f <= 90.0):
                raise OsrmRoutingError(
                    "Routing service returned out-of-range coordinates.",
                    status_code=502,
                    reason="invalid_response",
                )
            coords.append((lon_f, lat_f))

        dist_f = float(distance)
        dur_f = float(duration)
        mid_pt = coords[len(coords) // 2]
        sig = (
            round(dist_f),
            round(dur_f),
            len(coords),
            round(mid_pt[0], 4),
            round(mid_pt[1], 4),
        )
        if sig in seen_signatures:
            continue
        seen_signatures.add(sig)
        parsed.append(OsrmRoute(distance_m=dist_f, duration_s=dur_f, coordinates=coords))
        if len(parsed) >= MAX_ROUTE_ALTERNATIVES:
            break

    return parsed


def _get_cached_routes(cache_key: str, max_age_minutes: int) -> list[OsrmRoute] | None:
    cutoff = datetime.now(UTC) - timedelta(minutes=max(1, max_age_minutes))
    with db_session() as conn:
        row = conn.execute(
            "SELECT payload_json, fetched_at FROM osrm_cache WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
    if row is None:
        return None

    try:
        fetched_at = datetime.fromisoformat(row["fetched_at"])
    except ValueError:
        return None
    if fetched_at.tzinfo is None:
        fetched_at = fetched_at.replace(tzinfo=UTC)
    if fetched_at < cutoff:
        return None

    try:
        raw_items = json.loads(row["payload_json"])
    except ValueError:
        return None
    if not isinstance(raw_items, list) or not raw_items:
        return None

    routes: list[OsrmRoute] = []
    for item in raw_items:
        if not isinstance(item, dict):
            return None
        dist = item.get("distance_m")
        dur = item.get("duration_s")
        coords_raw = item.get("coordinates")
        if (
            not _is_finite_number(dist)
            or not _is_finite_number(dur)
            or not isinstance(coords_raw, list)
            or len(coords_raw) < 2
        ):
            return None
        coords: list[tuple[float, float]] = []
        for pt in coords_raw:
            if (
                not isinstance(pt, (list, tuple))
                or len(pt) < 2
                or not _is_finite_number(pt[0])
                or not _is_finite_number(pt[1])
            ):
                return None
            coords.append((float(pt[0]), float(pt[1])))
        routes.append(
            OsrmRoute(distance_m=float(dist), duration_s=float(dur), coordinates=coords)
        )
    return routes[:MAX_ROUTE_ALTERNATIVES]


def _save_cached_routes(
    cache_key: str,
    routes: list[OsrmRoute],
    *,
    max_age_minutes: int,
) -> None:
    now_dt = datetime.now(UTC)
    encoded = json.dumps([asdict(route) for route in routes])
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO osrm_cache (cache_key, payload_json, fetched_at)
            VALUES (?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                fetched_at = excluded.fetched_at
            """,
            (cache_key, encoded, now_dt.isoformat()),
        )
        prune_expired_cache_rows(
            conn,
            "osrm_cache",
            max_age_minutes=max_age_minutes,
            now=now_dt,
        )


async def _wait_for_rate_slot() -> None:
    """Enforce a process-wide minimum interval between outbound OSRM requests."""
    global _last_request_monotonic
    min_interval = settings.osrm_min_interval_seconds
    async with _throttle_lock:
        if min_interval > 0.0 and _last_request_monotonic is not None:
            elapsed = time.monotonic() - _last_request_monotonic
            if elapsed < min_interval:
                await asyncio.sleep(min_interval - elapsed)
        _last_request_monotonic = time.monotonic()


def reset_osrm_throttle_for_tests() -> None:
    """Reset the module-level OSRM monotonic timestamp (for deterministic unit tests)."""
    global _last_request_monotonic
    _last_request_monotonic = None


async def fetch_osrm_routes(
    origin_lat: float,
    origin_lon: float,
    dest_lat: float,
    dest_lon: float,
    *,
    mode: TravelMode = "foot",
    cache_minutes: int | None = None,
) -> tuple[list[OsrmRoute], bool]:
    """Fetch up to 3 validated OSRM routes with SQLite caching, singleflight, and 1 req/s throttle."""
    ttl = cache_minutes if cache_minutes is not None else settings.osrm_cache_minutes
    key = osrm_cache_key(mode, origin_lat, origin_lon, dest_lat, dest_lon)

    cached = _get_cached_routes(key, ttl)
    if cached is not None:
        return cached, True

    async def _fetch_and_cache() -> tuple[list[OsrmRoute], bool]:
        rechecked = _get_cached_routes(key, ttl)
        if rechecked is not None:
            return rechecked, True

        await _wait_for_rate_slot()
        url = _build_osrm_url(mode, origin_lat, origin_lon, dest_lat, dest_lon)
        headers = {"User-Agent": settings.osrm_user_agent}
        alternatives_count = max(0, min(MAX_ROUTE_ALTERNATIVES - 1, settings.osrm_alternatives_count))
        params = {
            "alternatives": str(alternatives_count),
            "overview": "full",
            "geometries": "geojson",
            "steps": "false",
        }

        try:
            async with httpx.AsyncClient(timeout=settings.osrm_timeout_seconds) as client:
                resp = await client.get(url, params=params, headers=headers)
        except httpx.TimeoutException as exc:
            raise OsrmRoutingError(
                "OpenStreetMap routing timed out; retry shortly.",
                status_code=504,
                reason="timeout",
            ) from exc
        except httpx.HTTPError as exc:
            raise OsrmRoutingError(
                "OpenStreetMap routing service is temporarily unreachable.",
                status_code=503,
                reason="network_error",
            ) from exc

        if resp.status_code == 429:
            raise OsrmRoutingError(
                "OpenStreetMap routing rate limit reached; retry in a moment.",
                status_code=503,
                reason="rate_limited",
            )
        if resp.status_code == 400:
            try:
                err_payload = resp.json()
            except ValueError:
                err_payload = None
            if isinstance(err_payload, dict):
                err_code = err_payload.get("code")
                if isinstance(err_code, str) and err_code in {"NoRoute", "NoSegment"}:
                    raise OsrmRoutingError(
                        "No pedestrian or cycling route found between these coordinates.",
                        status_code=422,
                        reason="no_route",
                    )
        if resp.status_code >= 400:
            raise OsrmRoutingError(
                "OpenStreetMap routing request failed.",
                status_code=503,
                reason="upstream_http_error",
            )

        try:
            payload = resp.json()
        except ValueError as exc:
            raise OsrmRoutingError(
                "Routing service returned invalid JSON.",
                status_code=502,
                reason="invalid_json",
            ) from exc

        routes = parse_osrm_routes(payload)
        _save_cached_routes(key, routes, max_age_minutes=ttl)
        return routes, False

    sf_key = ("osrm", key)
    return await singleflight.do(sf_key, _fetch_and_cache)


def sample_linestring_points(
    coordinates: Sequence[tuple[float, float]],
    *,
    sample_count: int | None = None,
) -> list[tuple[float, float]]:
    """
    Sample 3 to 5 evenly spaced (lat, lon) points along a GeoJSON [lon, lat] LineString
    by cumulative haversine distance.
    """
    if len(coordinates) < 2:
        raise ValueError("LineString must contain at least 2 coordinates")

    cum_km = [0.0]
    for idx in range(1, len(coordinates)):
        lon1, lat1 = coordinates[idx - 1]
        lon2, lat2 = coordinates[idx]
        cum_km.append(cum_km[-1] + haversine_km(lat1, lon1, lat2, lon2))

    total_km = cum_km[-1]
    if sample_count is None:
        if total_km < 2.0:
            count = 3
        elif total_km < 6.0:
            count = 4
        else:
            count = 5
    else:
        count = max(3, min(5, sample_count))

    if total_km <= 0.0:
        lon0, lat0 = coordinates[0]
        return [(lat0, lon0) for _ in range(count)]

    sampled: list[tuple[float, float]] = []
    seg_idx = 0
    last_seg = len(coordinates) - 2
    for i in range(count):
        target_d = total_km * (i / (count - 1))
        while seg_idx < last_seg and cum_km[seg_idx + 1] < target_d:
            seg_idx += 1
        seg_start_d = cum_km[seg_idx]
        seg_end_d = cum_km[seg_idx + 1]
        seg_len = seg_end_d - seg_start_d
        t = 0.0 if seg_len <= 0.0 else min(1.0, max(0.0, (target_d - seg_start_d) / seg_len))
        lon1, lat1 = coordinates[seg_idx]
        lon2, lat2 = coordinates[seg_idx + 1]
        lat = lat1 + t * (lat2 - lat1)
        dlon = ((lon2 - lon1 + 180.0) % 360.0) - 180.0
        lon = ((lon1 + t * dlon + 180.0) % 360.0) - 180.0
        sampled.append((round(lat, 5), round(lon, 5)))
    return sampled


def order_unique_cells_for_routes(
    route_samples: Sequence[Sequence[tuple[float, float]]],
) -> list[tuple[float, float]]:
    """
    Order unique 2-decimal spatial grid cells across routes so endpoints and
    divergent route midpoints are prioritized under the live lookup cap.
    """
    ordered: list[tuple[float, float]] = []
    seen: set[tuple[float, float]] = set()

    def _add(pt: tuple[float, float]) -> None:
        cell = grid_cell(pt[0], pt[1])
        if cell not in seen:
            seen.add(cell)
            ordered.append(cell)

    # 1. Start and end points first
    for pts in route_samples:
        if pts:
            _add(pts[0])
            _add(pts[-1])

    # 2. Midpoints of each route next (captures corridor divergence)
    for pts in route_samples:
        if len(pts) >= 3:
            _add(pts[len(pts) // 2])

    # 3. Remaining points round-robin across routes
    max_len = max((len(pts) for pts in route_samples), default=0)
    for idx in range(max_len):
        for pts in route_samples:
            if idx < len(pts):
                _add(pts[idx])

    return ordered


def compute_route_exposure(
    *,
    duration_s: float,
    avg_pm25_ug_m3: float,
    mode: TravelMode,
) -> tuple[float, float]:
    """Compute cumulative inhaled PM2.5 (ug) and % of modeled 24h reference (300 ug; WHO 15 ug/m3 * assumed 20 m3/day)."""
    duration_min = max(0.0, duration_s / 60.0)
    ventilation_l_min = TRAVEL_MODE_VENTILATION_L_MIN[mode]
    total_air_m3 = (ventilation_l_min * duration_min) / 1000.0
    inhaled_ug = avg_pm25_ug_m3 * total_air_m3
    who_pct = (inhaled_ug / WHO_DAILY_INHALED_BUDGET_UG) * 100.0
    return inhaled_ug, who_pct
