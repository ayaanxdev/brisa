from __future__ import annotations

import math
from dataclasses import dataclass


@dataclass(frozen=True)
class StationReading:
    station_id: str
    station_name: str
    lat: float
    lon: float
    pm25_ug_m3: float
    age_hours: float


@dataclass(frozen=True)
class ExcludedStation:
    station_id: str
    station_name: str
    lat: float
    lon: float
    distance_km: float
    age_hours: float
    reason: str


@dataclass(frozen=True)
class SpikeRejection:
    station_id: str
    station_name: str
    lat: float
    lon: float
    distance_km: float
    pm25_ug_m3: float
    median_pm25: float
    reason: str


@dataclass(frozen=True)
class FusionOutput:
    fused_pm25: float | None
    uncertainty_pm25: float | None
    source_type: str  # "live_fused" | "regional_estimate" | "unavailable"
    used_stations: list[dict[str, float | str]]
    excluded_stations: list[ExcludedStation]
    spike_rejections: list[SpikeRejection]


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    a = min(1.0, max(0.0, a))
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Compass bearing in degrees (0=N, 90=E) from point 1 toward point 2."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360.0) % 360.0


def _angular_diff_deg(a: float, b: float) -> float:
    return abs((a - b + 180.0) % 360.0 - 180.0)


def fuse_station_readings(
    *,
    target_lat: float,
    target_lon: float,
    readings: list[StationReading],
    wind_from_deg: float | None = None,
    wind_speed_ms: float | None = None,
    fallback_pm25: float | None = None,
    max_age_hours: float = 6.0,
) -> FusionOutput:
    excluded: list[ExcludedStation] = []
    fresh_candidates: list[tuple[StationReading, float]] = []

    for r in readings:
        dist = haversine_km(target_lat, target_lon, r.lat, r.lon)
        invalid_reading = (
            not math.isfinite(r.pm25_ug_m3)
            or not math.isfinite(r.age_hours)
            or r.age_hours < 0
            or r.age_hours > max_age_hours
            or r.pm25_ug_m3 < 0
        )
        if invalid_reading:
            excluded.append(
                ExcludedStation(
                    station_id=r.station_id,
                    station_name=r.station_name,
                    lat=r.lat,
                    lon=r.lon,
                    distance_km=round(dist, 2),
                    age_hours=round(r.age_hours, 2)
                    if math.isfinite(r.age_hours)
                    else r.age_hours,
                    reason="stale_or_invalid",
                )
            )
        else:
            fresh_candidates.append((r, dist))

    if not fresh_candidates:
        if (
            fallback_pm25 is not None
            and math.isfinite(fallback_pm25)
            and fallback_pm25 >= 0
        ):
            return FusionOutput(
                fused_pm25=round(fallback_pm25, 2),
                uncertainty_pm25=round(max(8.0, 0.25 * fallback_pm25), 2),
                source_type="regional_estimate",
                used_stations=[],
                excluded_stations=excluded,
                spike_rejections=[],
            )
        return FusionOutput(
            fused_pm25=None,
            uncertainty_pm25=None,
            source_type="unavailable",
            used_stations=[],
            excluded_stations=excluded,
            spike_rejections=[],
        )

    # 3x-median outlier check when at least 3 fresh stations exist
    rejections: list[SpikeRejection] = []
    survivors: list[tuple[StationReading, float]] = []
    if len(fresh_candidates) >= 3:
        vals = sorted(r.pm25_ug_m3 for r, _ in fresh_candidates)
        mid = len(vals) // 2
        median_val = (
            vals[mid] if len(vals) % 2 == 1 else 0.5 * (vals[mid - 1] + vals[mid])
        )
        for r, dist in fresh_candidates:
            if r.pm25_ug_m3 > 3.0 * median_val and (r.pm25_ug_m3 - median_val) > 25.0:
                rejections.append(
                    SpikeRejection(
                        station_id=r.station_id,
                        station_name=r.station_name,
                        lat=r.lat,
                        lon=r.lon,
                        distance_km=round(dist, 2),
                        pm25_ug_m3=round(r.pm25_ug_m3, 2),
                        median_pm25=round(median_val, 2),
                        reason="exceeds_3x_median_and_25_ug_m3",
                    )
                )
            else:
                survivors.append((r, dist))
        # Safety guard: if all stations were somehow rejected, keep fresh_candidates
        if not survivors:
            rejections.clear()
            survivors = fresh_candidates
    else:
        survivors = fresh_candidates

    # Wind-aware IDW weights
    speed_factor = 0.0
    if (
        wind_from_deg is not None
        and wind_speed_ms is not None
        and math.isfinite(wind_from_deg)
        and math.isfinite(wind_speed_ms)
        and wind_speed_ms > 0
    ):
        speed_factor = min(1.0, wind_speed_ms / 5.0)

    weights: list[float] = []
    values: list[float] = []
    used_meta: list[dict[str, float | str]] = []

    for r, dist in survivors:
        base_w = 1.0 / ((dist + 0.5) ** 2)
        wind_boost = 1.0
        if wind_from_deg is not None and speed_factor > 0.0:
            # Station sits upwind if target lies roughly downwind of station ->
            # bearing from target toward station matches wind_from_deg
            bearing_to_station = _bearing_deg(target_lat, target_lon, r.lat, r.lon)
            diff_deg = _angular_diff_deg(bearing_to_station, wind_from_deg)
            upwind_alignment = max(0.0, math.cos(math.radians(diff_deg)))
            wind_boost = 1.0 + 0.6 * upwind_alignment * speed_factor

        w = base_w * wind_boost
        weights.append(w)
        values.append(r.pm25_ug_m3)
        used_meta.append(
            {
                "station_id": r.station_id,
                "station_name": r.station_name,
                "lat": r.lat,
                "lon": r.lon,
                "distance_km": round(dist, 2),
                "age_hours": round(r.age_hours, 2),
                "pm25_ug_m3": round(r.pm25_ug_m3, 2),
                "weight": round(w, 4),
            }
        )

    total_w = sum(weights)
    fused = sum(w * v for w, v in zip(weights, values, strict=True)) / total_w

    # Weighted spread + nearest-station distance penalty for uncertainty band
    weighted_var = (
        sum(w * ((v - fused) ** 2) for w, v in zip(weights, values, strict=True))
        / total_w
    )
    nearest_km = min(dist for _, dist in survivors)
    distance_penalty = 1.5 * (nearest_km / 10.0)
    uncertainty = math.sqrt(weighted_var) + distance_penalty + 2.0

    # Use unrounded weights so distant stations keep accurate shares
    for item, w in zip(used_meta, weights, strict=True):
        item["weight_share"] = round(w / total_w, 3)

    return FusionOutput(
        fused_pm25=round(fused, 2),
        uncertainty_pm25=round(uncertainty, 2),
        source_type="live_fused",
        used_stations=used_meta,
        excluded_stations=excluded,
        spike_rejections=rejections,
    )
