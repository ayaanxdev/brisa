from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from app.config import settings
from app.core.singleflight import singleflight
from app.db import db_session, prune_expired_cache_rows


class GeocodeError(Exception):
    """Typed, user-safe error raised when upstream geocoding fails."""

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
class GeocodePlace:
    label: str
    subtitle: str
    lat: float
    lon: float


def normalize_geocode_query(raw: str) -> str:
    return " ".join(raw.strip().split())


def geocode_cache_key(
    query: str,
    *,
    bias_lat: float | None = None,
    bias_lon: float | None = None,
    limit: int = 5,
) -> str:
    q_norm = normalize_geocode_query(query).lower()
    if bias_lat is not None and bias_lon is not None:
        # 1-decimal (~11 km) bias bucket keeps nearby pans warm in SQLite cache.
        b_lat = round(bias_lat, 1) + 0.0
        b_lon = round(bias_lon, 1) + 0.0
        bias_part = f"{b_lat:.1f},{b_lon:.1f}"
    else:
        bias_part = "global"
    return f"geocode:{q_norm}:{bias_part}:{limit}"


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.strip().split())


def _is_valid_coord(lat: Any, lon: Any) -> bool:
    if isinstance(lat, bool) or isinstance(lon, bool):
        return False
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return False
    lat_f = float(lat)
    lon_f = float(lon)
    return (
        math.isfinite(lat_f)
        and math.isfinite(lon_f)
        and -90.0 <= lat_f <= 90.0
        and -180.0 <= lon_f <= 180.0
    )


def parse_photon_features(payload: Any, *, limit: int = 5) -> list[GeocodePlace]:
    """Validate and normalize a Photon GeoJSON FeatureCollection response."""
    if not isinstance(payload, dict):
        raise GeocodeError(
            "Place search returned a malformed response.",
            status_code=502,
            reason="invalid_response",
        )
    features = payload.get("features")
    if not isinstance(features, list):
        raise GeocodeError(
            "Place search returned a malformed response.",
            status_code=502,
            reason="invalid_response",
        )

    results: list[GeocodePlace] = []
    seen: set[tuple[str, float, float]] = set()

    for feature in features:
        if not isinstance(feature, dict):
            continue
        geom = feature.get("geometry")
        if not isinstance(geom, dict):
            continue
        coords = geom.get("coordinates")
        if not isinstance(coords, list) or len(coords) < 2:
            continue
        lon_raw, lat_raw = coords[0], coords[1]
        if not _is_valid_coord(lat_raw, lon_raw):
            continue
        lat = round(float(lat_raw), 6)
        lon = round(float(lon_raw), 6)

        props = feature.get("properties")
        props_dict = props if isinstance(props, dict) else {}

        name = _clean_text(props_dict.get("name"))
        housenumber = _clean_text(props_dict.get("housenumber"))
        street = _clean_text(props_dict.get("street"))
        street_line = " ".join(part for part in (housenumber, street) if part)
        locality = (
            _clean_text(props_dict.get("suburb"))
            or _clean_text(props_dict.get("district"))
            or _clean_text(props_dict.get("city"))
            or _clean_text(props_dict.get("town"))
            or _clean_text(props_dict.get("village"))
        )
        city = (
            _clean_text(props_dict.get("city"))
            or _clean_text(props_dict.get("town"))
            or _clean_text(props_dict.get("village"))
        )
        state = _clean_text(props_dict.get("state"))
        country = _clean_text(props_dict.get("country"))

        label = name or street_line or locality or city or state or country
        if not label:
            continue

        subtitle_parts: list[str] = []
        seen_parts = {label.lower()}
        for candidate in (street_line, locality, city, state, country):
            if not candidate:
                continue
            key = candidate.lower()
            if key in seen_parts:
                continue
            seen_parts.add(key)
            subtitle_parts.append(candidate)

        subtitle = ", ".join(subtitle_parts)
        dedupe_key = (label.lower(), round(lat, 4), round(lon, 4))
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)
        results.append(
            GeocodePlace(
                label=label,
                subtitle=subtitle,
                lat=lat,
                lon=lon,
            )
        )
        if len(results) >= limit:
            break

    return results


def _get_cached_geocode(cache_key: str) -> list[GeocodePlace] | None:
    cutoff = datetime.now(UTC) - timedelta(minutes=max(1, settings.geocode_cache_minutes))
    with db_session() as conn:
        row = conn.execute(
            "SELECT payload_json, fetched_at FROM geocode_cache WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
        if row is None:
            return None
        try:
            fetched_at = datetime.fromisoformat(row["fetched_at"])
        except ValueError:
            return None
        if fetched_at < cutoff:
            return None
        try:
            raw = json.loads(row["payload_json"])
        except ValueError:
            return None
    if not isinstance(raw, list):
        return None
    places: list[GeocodePlace] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        label = _clean_text(item.get("label"))
        subtitle = _clean_text(item.get("subtitle"))
        lat = item.get("lat")
        lon = item.get("lon")
        if label and _is_valid_coord(lat, lon):
            places.append(
                GeocodePlace(
                    label=label,
                    subtitle=subtitle,
                    lat=float(lat),
                    lon=float(lon),
                )
            )
    return places


def _save_cached_geocode(cache_key: str, places: list[GeocodePlace]) -> None:
    now = datetime.now(UTC)
    payload_json = json.dumps([asdict(item) for item in places], ensure_ascii=False)
    with db_session() as conn:
        prune_expired_cache_rows(
            conn,
            "geocode_cache",
            max_age_minutes=settings.geocode_cache_minutes,
            now=now,
        )
        conn.execute(
            """
            INSERT INTO geocode_cache (cache_key, payload_json, fetched_at)
            VALUES (?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                fetched_at = excluded.fetched_at
            """,
            (cache_key, payload_json, now.isoformat()),
        )


async def search_places(
    query: str,
    *,
    bias_lat: float | None = None,
    bias_lon: float | None = None,
    limit: int = 5,
    client: httpx.AsyncClient | None = None,
) -> tuple[list[GeocodePlace], bool]:
    """Search global place names via Photon with SQLite WAL caching & singleflight."""
    cleaned = normalize_geocode_query(query)
    if bias_lat is None or bias_lon is None:
        effective_lat: float | None = None
        effective_lon: float | None = None
    else:
        effective_lat = bias_lat
        effective_lon = bias_lon

    key = geocode_cache_key(
        cleaned,
        bias_lat=effective_lat,
        bias_lon=effective_lon,
        limit=limit,
    )
    cached = _get_cached_geocode(key)
    if cached is not None:
        return cached[:limit], True

    async def _fetch_and_cache() -> tuple[list[GeocodePlace], bool]:
        rechecked = _get_cached_geocode(key)
        if rechecked is not None:
            return rechecked[:limit], True

        params: dict[str, Any] = {"q": cleaned, "limit": limit}
        if effective_lat is not None and effective_lon is not None:
            params["lat"] = round(effective_lat, 3)
            params["lon"] = round(effective_lon, 3)

        try:
            if client is not None:
                resp = await client.get(settings.geocode_base_url, params=params)
            else:
                async with httpx.AsyncClient(
                    timeout=httpx.Timeout(settings.geocode_timeout_seconds),
                    headers={
                        "User-Agent": settings.osrm_user_agent,
                        "Accept": "application/json",
                    },
                ) as own_client:
                    resp = await own_client.get(settings.geocode_base_url, params=params)
            resp.raise_for_status()
            payload = resp.json()
        except httpx.TimeoutException as exc:
            raise GeocodeError(
                "Place search timed out; try again or pick directly on the map.",
                status_code=504,
                reason="upstream_timeout",
            ) from exc
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            if status == 429:
                raise GeocodeError(
                    "Place search is temporarily busy; try again shortly.",
                    status_code=429,
                    reason="upstream_rate_limited",
                ) from exc
            raise GeocodeError(
                "Place search service returned an error.",
                status_code=502,
                reason="upstream_http_error",
            ) from exc
        except httpx.RequestError as exc:
            raise GeocodeError(
                "Place search service is unreachable.",
                status_code=503,
                reason="upstream_unreachable",
            ) from exc
        except ValueError as exc:
            raise GeocodeError(
                "Place search returned unreadable JSON.",
                status_code=502,
                reason="invalid_response",
            ) from exc

        parsed = parse_photon_features(payload, limit=limit)
        _save_cached_geocode(key, parsed)
        return parsed, False

    return await singleflight.do(("geocode", key), _fetch_and_cache)
