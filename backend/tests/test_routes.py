from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from app import main
from app.api import routes
from app.core.fusion import StationReading
from app.main import app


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
            )
        ]

    async def hotspots_with_wind(
        lat: float,
        lon: float,
        **kwargs: Any,
    ) -> dict[str, Any]:
        return {
            "count_50km": 2,
            "upwind_count": 1,
            "nearest_km": 2.5,
            "max_frp_mw": 12.3,
            "hotspots": _hotspots(),
        }

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", station_readings)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots_with_wind", hotspots_with_wind)

    with TestClient(app) as client:
        response = client.get("/api/v1/air/current?lat=12.9716&lon=77.5946")

    assert response.status_code == 200
    body = response.json()
    assert body["pm25_ug_m3"] == 19.0
    assert body["source_type"] == "live_fused"
    assert body["wind"] == {
        "speed_ms": 3.0,
        "from_deg": 270.0,
        "temperature_c": 28.0,
    }
    assert body["aqi"]["india_naqi"] is not None
    assert body["aqi"]["us_epa_aqi"] is not None
    assert body["provenance"]["used_stations"][0]["station_id"] == "station-1"
    assert body["provenance"]["excluded_stations"] == []
    assert body["provenance"]["spike_rejections"] == []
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

    async def hotspots_with_wind(
        lat: float,
        lon: float,
        **kwargs: Any,
    ) -> dict[str, Any]:
        return {
            "count_50km": 0,
            "upwind_count": 0,
            "nearest_km": None,
            "max_frp_mw": None,
            "hotspots": [],
        }

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", station_readings)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots_with_wind", hotspots_with_wind)

    with TestClient(app) as client:
        response = client.get("/api/v1/air/current?lat=34.1526&lon=77.5771")

    assert response.status_code == 200
    body = response.json()
    assert body["wind"] == {
        "speed_ms": None,
        "from_deg": None,
        "temperature_c": -4.5,
    }
