from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app import main
from app.api import routes
from app.config import APP_VERSION, settings
from app.core.fusion import StationReading
from app.main import app
from app.services import open_meteo as open_meteo_service


def _hotspots() -> list[dict[str, Any]]:
    return [
        {
            "latitude": 12.98,
            "longitude": 77.59,
            "distance_km": 2.5,
            "bearing_from_target_deg": 25.0,
            "brightness": 320.0,
            "frp": 12.3,
            "confidence": "h",
            "acq_date": "2026-12-16",
            "acq_time": "0830",
            "satellite": "NOAA-20",
            "is_upwind": True,
        },
        {
            "latitude": 12.99,
            "longitude": 77.60,
            "distance_km": 4.0,
            "bearing_from_target_deg": 35.0,
            "brightness": 300.0,
            "frp": 8.0,
            "confidence": "n",
            "acq_date": "2026-12-16",
            "acq_time": "0835",
            "satellite": "NOAA-20",
            "is_upwind": False,
        },
    ]


def test_health_route_returns_ok(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    with TestClient(app) as client:
        response = client.get("/api/v1/health")

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "service": "brisa-backend",
        "version": APP_VERSION,
        "phase": "phase-1",
    }


def test_current_air_route_returns_fusion_aqi_and_hotspot_summary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)

    async def open_meteo(lat: float, lon: float) -> dict[str, Any]:
        return {
            "cache_hit": True,
            "air_quality": {
                "current": {
                    "pm2_5": 21.0,
                    "pm10": 45.0,
                    "nitrogen_dioxide": 20.0,
                    "ozone": 30.0,
                    "sulphur_dioxide": 10.0,
                    "carbon_monoxide": 500.0,
                }
            },
            "weather": {
                "current": {
                    "wind_speed_10m": 3.0,
                    "wind_direction_10m": 270.0,
                    "temperature_2m": 28.0,
                }
            },
        }

    async def station_readings(lat: float, lon: float) -> list[StationReading]:
        return [
            StationReading(
                "station-1",
                "Nearby station",
                12.972,
                77.595,
                pm25_ug_m3=19.0,
                age_hours=0.5,
            ),
            StationReading(
                "station-2",
                "Nearby station 2",
                12.971,
                77.594,
                pm25_ug_m3=20.0,
                age_hours=0.6,
            ),
            StationReading(
                "station-3",
                "Nearby station 3",
                12.973,
                77.596,
                pm25_ug_m3=21.0,
                age_hours=0.4,
            ),
            StationReading(
                "spike-1",
                "Spike sensor",
                12.975,
                77.599,
                pm25_ug_m3=250.0,
                age_hours=0.3,
            ),
            StationReading(
                "stale-1",
                "Stale sensor",
                12.978,
                77.601,
                pm25_ug_m3=18.0,
                age_hours=9.0,
            ),
        ]

    captured_hotspot_days: list[int | None] = []

    async def fake_hotspots(
        lat: float,
        lon: float,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        captured_hotspot_days.append(kwargs.get("days"))
        return [
            {
                "latitude": 12.9716,
                "longitude": 77.50,  # West of target -> upwind when wind_from=270
                "distance_km": 2.5,
                "bearing_from_target_deg": 270.0,
                "brightness": 320.0,
                "frp": 12.3,
                "confidence": "h",
                "acq_date": "2026-12-16",
                "acq_time": "0830",
                "satellite": "NOAA-20",
                "is_upwind": False,
            },
            {
                "latitude": 12.9716,
                "longitude": 77.68,  # East of target -> downwind when wind_from=270
                "distance_km": 4.0,
                "bearing_from_target_deg": 90.0,
                "brightness": 300.0,
                "frp": 8.0,
                "confidence": "n",
                "acq_date": "2026-12-16",
                "acq_time": "0835",
                "satellite": "NOAA-20",
                "is_upwind": False,
            },
        ]

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", station_readings)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", fake_hotspots)

    with TestClient(app) as client:
        response = client.get("/api/v1/air/current?lat=12.9716&lon=77.5946")

    assert response.status_code == 200
    assert captured_hotspot_days == [2]
    body = response.json()
    assert body["pm25_ug_m3"] is not None
    assert 19.0 <= body["pm25_ug_m3"] <= 21.0
    assert body["source_type"] == "live_fused"
    assert body["wind"] == {
        "speed_ms": 3.0,
        "from_deg": 270.0,
        "temperature_c": 28.0,
    }
    assert body["aqi"]["india_naqi"] is not None
    assert body["aqi"]["us_epa_aqi"] is not None
    used = body["provenance"]["used_stations"][0]
    assert used["station_id"] == "station-1"
    assert used["lat"] == 12.972
    assert used["lon"] == 77.595
    excluded = body["provenance"]["excluded_stations"]
    assert len(excluded) == 1
    assert excluded[0]["station_id"] == "stale-1"
    assert excluded[0]["lat"] == 12.978
    assert excluded[0]["lon"] == 77.601
    spikes = body["provenance"]["spike_rejections"]
    assert len(spikes) == 1
    assert spikes[0]["station_id"] == "spike-1"
    assert spikes[0]["lat"] == 12.975
    assert spikes[0]["lon"] == 77.599
    assert body["thermal_hotspots"] == {
        "count_50km": 2,
        "upwind_count": 1,
        "nearest_km": 2.5,
        "max_frp_mw": 12.3,
    }


def test_hotspots_route_returns_count_and_hotspot_list(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)

    async def hotspots(
        lat: float,
        lon: float,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        return _hotspots()

    monkeypatch.setattr(routes, "fetch_nearby_hotspots", hotspots)

    with TestClient(app) as client:
        response = client.get("/api/v1/hotspots?lat=28.6139&lon=77.2090")

    assert response.status_code == 200
    body = response.json()
    assert body["count"] == 2
    assert len(body["hotspots"]) == 2
    assert body["hotspots"][0]["frp"] == 12.3


def test_current_air_route_preserves_subzero_temperature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)

    async def open_meteo(lat: float, lon: float) -> dict[str, Any]:
        return {
            "cache_hit": False,
            "air_quality": {
                "current": {
                    "pm2_5": 15.0,
                    "pm10": -5.0,
                }
            },
            "weather": {
                "current": {
                    "wind_speed_10m": -1.0,
                    "wind_direction_10m": float("inf"),
                    "temperature_2m": -4.5,
                }
            },
        }

    async def station_readings(lat: float, lon: float) -> list[StationReading]:
        return []

    async def fake_hotspots(
        lat: float,
        lon: float,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        return []

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", station_readings)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", fake_hotspots)

    with TestClient(app) as client:
        response = client.get("/api/v1/air/current?lat=34.1526&lon=77.5771")

    assert response.status_code == 200
    body = response.json()
    assert body["wind"] == {
        "speed_ms": None,
        "from_deg": None,
        "temperature_c": -4.5,
    }


def test_current_air_route_exposes_trend_cleanest_window_and_six_pollutants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    # 06:30 UTC == 12:00 IST (utc_offset_seconds=19800)
    monkeypatch.setattr(
        open_meteo_service,
        "_utc_now",
        lambda: datetime(2026, 12, 17, 6, 30, tzinfo=UTC),
    )

    hourly_times = [f"2026-12-16T{h:02d}:00" for h in range(24)] + [
        f"2026-12-17T{h:02d}:00" for h in range(24)
    ] + [f"2026-12-18T{h:02d}:00" for h in range(24)]
    # Make index 36 (2026-12-17T12:00) "now", and place cleanest 2h window at 15:00-17:00
    hourly_pm25 = [85.0] * len(hourly_times)
    hourly_pm25[39] = 28.0  # 2026-12-17T15:00
    hourly_pm25[40] = 30.0  # 2026-12-17T16:00

    async def open_meteo(lat: float, lon: float) -> dict[str, Any]:
        return {
            "cache_hit": False,
            "air_quality": {
                "utc_offset_seconds": 19800,
                "current": {
                    "time": "2026-12-17T11:45",
                    "pm2_5": 68.0,
                    "pm10": 112.4,
                    "ozone": 44.2,
                    "nitrogen_dioxide": 38.6,
                    "sulphur_dioxide": 14.3,
                    "carbon_monoxide": 920.0,
                },
                "hourly": {
                    "time": hourly_times,
                    "pm2_5": hourly_pm25,
                },
            },
            "weather": {
                "current": {
                    "wind_speed_10m": 3.4,
                    "wind_direction_10m": 280.0,
                    "temperature_2m": 21.5,
                }
            },
        }

    async def station_readings(lat: float, lon: float) -> list[StationReading]:
        return [
            StationReading(
                "s-1",
                "Central Station",
                12.972,
                77.595,
                pm25_ug_m3=64.0,
                age_hours=0.4,
            )
        ]

    async def fake_hotspots(
        lat: float,
        lon: float,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        return []

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", station_readings)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", fake_hotspots)

    with TestClient(app) as client:
        response = client.get("/api/v1/air/current?lat=12.9716&lon=77.5946")

    assert response.status_code == 200
    body = response.json()
    assert body["pm10_ug_m3"] == 112.4
    assert body["pollutants"] == {
        "pm25_ug_m3": 64.0,
        "pm10_ug_m3": 112.4,
        "o3_ug_m3": 44.2,
        "no2_ug_m3": 38.6,
        "so2_ug_m3": 14.3,
        "co_mg_m3": 0.92,
    }
    assert len(body["pm25_trend_48h"]) == 48
    assert body["cleanest_window_24h"] == {
        "start_time": "2026-12-17T15:00",
        "end_time": "2026-12-17T17:00",
        "avg_pm25_ug_m3": 29.0,
        "hours_ahead": 3,
    }


def test_scalar_docs_portal_mounted_with_dark_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    with TestClient(app) as client:
        docs_res = client.get("/docs")
        redoc_res = client.get("/redoc")
        openapi_res = client.get("/openapi.json")

    assert docs_res.status_code == 200
    assert "@scalar/api-reference" in docs_res.text
    assert "swagger-ui" not in docs_res.text.lower()
    assert redoc_res.status_code == 404
    assert openapi_res.status_code == 200
    schema = openapi_res.json()
    assert schema["info"]["title"] == "Brisa"
    assert "/api/v1/air/current" in schema["paths"]
    assert schema["paths"]["/api/v1/air/current"]["get"]["tags"] == [
        "Air Quality & Provenance"
    ]


def test_cached_open_meteo_payload_advances_across_hour_boundary() -> None:
    hourly_times = [f"2026-12-16T{h:02d}:00" for h in range(24)] + [
        f"2026-12-17T{h:02d}:00" for h in range(24)
    ] + [f"2026-12-18T{h:02d}:00" for h in range(24)]
    hourly_pm25 = [90.0] * len(hourly_times)
    hourly_pm25[39] = 22.0  # 2026-12-17T15:00
    hourly_pm25[40] = 24.0  # 2026-12-17T16:00

    # Cached bundle still carries stale current.time=12:55 IST
    cached_bundle: dict[str, Any] = {
        "air_quality": {
            "utc_offset_seconds": 19800,
            "current": {"time": "2026-12-17T12:55"},
            "hourly": {"time": hourly_times, "pm2_5": hourly_pm25},
        }
    }

    # Before hour boundary: 07:25 UTC = 12:55 IST
    trend_before, win_before = open_meteo_service.extract_pm25_trend_and_cleanest_window(
        cached_bundle,
        now_utc=datetime(2026, 12, 17, 7, 25, tzinfo=UTC),
    )
    assert win_before == {
        "start_time": "2026-12-17T15:00",
        "end_time": "2026-12-17T17:00",
        "avg_pm25_ug_m3": 23.0,
        "hours_ahead": 3,
    }
    by_time_before = {pt["time"]: pt["is_forecast"] for pt in trend_before}
    assert by_time_before["2026-12-17T13:00"] is True

    # After hour boundary: 07:35 UTC = 13:05 IST on the same cached payload
    trend_after, win_after = open_meteo_service.extract_pm25_trend_and_cleanest_window(
        cached_bundle,
        now_utc=datetime(2026, 12, 17, 7, 35, tzinfo=UTC),
    )
    assert win_after == {
        "start_time": "2026-12-17T15:00",
        "end_time": "2026-12-17T17:00",
        "avg_pm25_ug_m3": 23.0,
        "hours_ahead": 2,
    }
    by_time_after = {pt["time"]: pt["is_forecast"] for pt in trend_after}
    assert by_time_after["2026-12-17T13:00"] is False


def test_cleanest_window_bounded_strictly_within_24h_horizon() -> None:
    hourly_times = [f"2026-12-17T{h:02d}:00" for h in range(24)] + [
        f"2026-12-18T{h:02d}:00" for h in range(24)
    ]
    hourly_pm25 = [80.0] * len(hourly_times)
    # 22h..24h window: 2026-12-18T10:00..12:00 (ends at +24h = 2026-12-18T12:00)
    hourly_pm25[34] = 20.0  # 2026-12-18T10:00
    hourly_pm25[35] = 20.0  # 2026-12-18T11:00
    # 23h..25h window: 2026-12-18T11:00..13:00 (ends at +25h; must be excluded)
    hourly_pm25[36] = 4.0  # 2026-12-18T12:00

    bundle: dict[str, Any] = {
        "air_quality": {
            "utc_offset_seconds": 0,
            "hourly": {"time": hourly_times, "pm2_5": hourly_pm25},
        }
    }

    _, cleanest = open_meteo_service.extract_pm25_trend_and_cleanest_window(
        bundle,
        now_utc=datetime(2026, 12, 17, 12, 15, tzinfo=UTC),
    )
    assert cleanest == {
        "start_time": "2026-12-18T10:00",
        "end_time": "2026-12-18T12:00",
        "avg_pm25_ug_m3": 20.0,
        "hours_ahead": 22,
    }


def test_current_air_parallel_fetch_and_graceful_degradation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    routes.air_rate_limiter.clear()
    started = asyncio.Event()
    active = 0
    max_active = 0

    async def open_meteo(lat: float, lon: float) -> dict[str, Any]:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active == 3:
            started.set()
        await asyncio.wait_for(started.wait(), timeout=1.0)
        active -= 1
        return {
            "cache_hit": False,
            "air_quality": {"current": {"pm2_5": 44.0}},
            "weather": {"current": {"wind_speed_10m": 2.0, "wind_direction_10m": 180.0}},
        }

    async def failing_openaq(lat: float, lon: float) -> list[StationReading]:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active == 3:
            started.set()
        await asyncio.wait_for(started.wait(), timeout=1.0)
        active -= 1
        raise httpx.ReadTimeout("openaq timed out")

    async def failing_firms(lat: float, lon: float, **kwargs: Any) -> list[dict[str, Any]]:
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active == 3:
            started.set()
        await asyncio.wait_for(started.wait(), timeout=1.0)
        active -= 1
        raise httpx.ConnectError("firms unavailable")

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", failing_openaq)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", failing_firms)

    with TestClient(app) as client:
        resp = client.get("/api/v1/air/current?lat=12.97&lon=77.59")

    assert resp.status_code == 200
    assert max_active == 3
    body = resp.json()
    assert body["source_type"] == "regional_estimate"
    assert body["pm25_ug_m3"] == 44.0
    assert body["thermal_hotspots"]["count_50km"] == 0


def test_current_air_open_meteo_errors_return_504_and_503(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    routes.air_rate_limiter.clear()

    async def empty_stations(lat: float, lon: float) -> list[StationReading]:
        return []

    async def empty_hotspots(lat: float, lon: float, **kwargs: Any) -> list[dict[str, Any]]:
        return []

    async def timeout_om(lat: float, lon: float) -> dict[str, Any]:
        raise httpx.ReadTimeout("om timeout")

    async def http_err_om(lat: float, lon: float) -> dict[str, Any]:
        req = httpx.Request("GET", "https://open-meteo.test")
        raise httpx.HTTPStatusError("502", request=req, response=httpx.Response(502, request=req))

    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", empty_stations)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", empty_hotspots)

    with TestClient(app) as client:
        monkeypatch.setattr(routes, "fetch_open_meteo_bundle", timeout_om)
        r504 = client.get("/api/v1/air/current?lat=12.97&lon=77.59")
        monkeypatch.setattr(routes, "fetch_open_meteo_bundle", http_err_om)
        r503 = client.get("/api/v1/air/current?lat=12.97&lon=77.59")

    assert r504.status_code == 504
    assert r504.headers["Cache-Control"] == "no-store"
    assert r503.status_code == 503
    assert r503.headers["Cache-Control"] == "no-store"


def test_air_and_hotspots_rate_limits_return_429(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "air_rate_limit_requests", 1)
    monkeypatch.setattr(settings, "hotspots_rate_limit_requests", 1)
    routes.air_rate_limiter.clear()
    routes.hotspots_rate_limiter.clear()

    async def fake_om(lat: float, lon: float) -> dict[str, Any]:
        return {"cache_hit": True, "air_quality": {"current": {"pm2_5": 10.0}}, "weather": {}}

    async def fake_stations(lat: float, lon: float) -> list[StationReading]:
        return []

    async def fake_hotspots(lat: float, lon: float, **kwargs: Any) -> list[dict[str, Any]]:
        return []

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", fake_om)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", fake_stations)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", fake_hotspots)

    with TestClient(app) as client:
        assert client.get("/api/v1/air/current?lat=12.97&lon=77.59").status_code == 200
        air_429 = client.get("/api/v1/air/current?lat=12.97&lon=77.59")
        assert air_429.status_code == 429
        assert "Retry-After" in air_429.headers

        assert client.get("/api/v1/hotspots?lat=12.97&lon=77.59").status_code == 200
        hs_429 = client.get("/api/v1/hotspots?lat=12.97&lon=77.59")
        assert hs_429.status_code == 429
        assert "Retry-After" in hs_429.headers
