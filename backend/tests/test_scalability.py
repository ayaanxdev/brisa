from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Self

import httpx
import pytest
from fastapi.testclient import TestClient

from app import db, main
from app.api import routes
from app.config import settings
from app.core import claimguard
from app.core.claimguard import (
    AdvisoryResult,
    FactGraph,
    advisory_cache_key,
    generate_advisory,
    reset_llm_hourly_calls,
    reset_provider_cooldowns,
    save_cached_advisory,
)
from app.core.ratelimit import SlidingWindowRateLimiter
from app.core.singleflight import SingleFlight
from app.main import app
from app.services import firms, open_meteo, openaq


@pytest.fixture
def isolated_sqlite(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(
        settings,
        "database_url",
        f"sqlite:///{(tmp_path / 'phase5a.db').as_posix()}",
    )
    db.init_db()
    routes.advisory_rate_limiter.clear()
    reset_provider_cooldowns()
    reset_llm_hourly_calls()


class _SlowJsonResponse:
    def __init__(self, payload: Any, status_code: int = 200) -> None:
        self._payload = payload
        self._status_code = status_code

    def raise_for_status(self) -> None:
        if self._status_code >= 400:
            req = httpx.Request("GET", "https://example.test")
            raise httpx.HTTPStatusError(
                f"HTTP {self._status_code}",
                request=req,
                response=httpx.Response(self._status_code, request=req),
            )

    def json(self) -> Any:
        return self._payload


@pytest.mark.asyncio
async def test_grid_bucketing_shares_open_meteo_cache_for_nearby_points(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    http_calls = 0

    class FakeClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: Any) -> _SlowJsonResponse:
            nonlocal http_calls
            http_calls += 1
            if "air-quality" in url:
                return _SlowJsonResponse({"current": {"pm2_5": 32.0}, "hourly": {}})
            return _SlowJsonResponse({"current": {"wind_speed_10m": 2.5}, "hourly": {}})

    monkeypatch.setattr(open_meteo.httpx, "AsyncClient", lambda **kwargs: FakeClient())

    first = await open_meteo.fetch_open_meteo_bundle(12.9716, 77.5946)
    second = await open_meteo.fetch_open_meteo_bundle(12.9744, 77.5881)

    assert first["cache_hit"] is False
    assert second["cache_hit"] is True
    assert http_calls == 2  # 1 AQ + 1 Weather for the first call only


@pytest.mark.asyncio
async def test_grid_bucketing_shares_openaq_cache_for_nearby_points(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    measured_at = (datetime.now(UTC) - timedelta(minutes=10)).isoformat()
    openaq_calls = 0

    class FakeOpenAQClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: Any) -> _SlowJsonResponse:
            nonlocal openaq_calls
            openaq_calls += 1
            if url.endswith("/latest"):
                return _SlowJsonResponse(
                    {"results": [{"sensorsId": 10, "value": 25.0, "datetime": {"utc": measured_at}}]}
                )
            return _SlowJsonResponse(
                {
                    "results": [
                        {
                            "id": 1,
                            "name": "Grid Station",
                            "coordinates": {"latitude": 12.972, "longitude": 77.592},
                            "sensors": [{"id": 10, "parameter": {"id": 2}}],
                        }
                    ]
                }
            )

    monkeypatch.setattr(settings, "openaq_api_key", "oaq-key")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", lambda **kwargs: FakeOpenAQClient())

    oaq_1 = await openaq.fetch_nearby_pm25_stations(12.9716, 77.5946)
    oaq_2 = await openaq.fetch_nearby_pm25_stations(12.9741, 77.5912)
    assert len(oaq_1) == 1
    assert len(oaq_2) == 1
    assert openaq_calls == 2  # 1 locations + 1 latest


@pytest.mark.asyncio
async def test_grid_bucketing_shares_firms_cache_for_nearby_points(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    firms_calls = 0

    class FakeCsvResp:
        text = (
            "latitude,longitude,brightness,frp,confidence,acq_date,acq_time,satellite\n"
            "28.614,77.209,315.0,5.2,h,2026-12-17,0800,NOAA-20\n"
        )

        def raise_for_status(self) -> None:
            return None

    class FakeFirmsClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: Any) -> FakeCsvResp:
            nonlocal firms_calls
            firms_calls += 1
            return FakeCsvResp()

    monkeypatch.setattr(settings, "nasa_firms_map_key", "firms-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: FakeFirmsClient())

    firms_1 = await firms.fetch_nearby_hotspots(28.614, 77.209, radius_km=50)
    firms_2 = await firms.fetch_nearby_hotspots(28.611, 77.212, radius_km=50)
    assert len(firms_1) == 1
    assert len(firms_2) == 1
    assert firms_1[0]["distance_km"] == 0.0
    assert firms_2[0]["distance_km"] > 0.0
    assert firms_calls == 1


@pytest.mark.asyncio
async def test_singleflight_coalesces_concurrent_cache_misses(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    fetch_started = asyncio.Event()
    upstream_calls = 0

    class FakeClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: Any) -> _SlowJsonResponse:
            nonlocal upstream_calls
            if "air-quality" in url:
                upstream_calls += 1
                fetch_started.set()
            await asyncio.sleep(0.03)
            if "air-quality" in url:
                return _SlowJsonResponse({"current": {"pm2_5": 48.0}, "hourly": {}})
            return _SlowJsonResponse({"current": {"wind_speed_10m": 3.2}, "hourly": {}})

    monkeypatch.setattr(open_meteo.httpx, "AsyncClient", lambda **kwargs: FakeClient())

    results = await asyncio.gather(
        open_meteo.fetch_open_meteo_bundle(12.971, 77.591),
        open_meteo.fetch_open_meteo_bundle(12.972, 77.592),
        open_meteo.fetch_open_meteo_bundle(12.973, 77.593),
    )

    assert upstream_calls == 1
    assert len(results) == 3
    assert all(res["air_quality"]["current"]["pm2_5"] == 48.0 for res in results)


@pytest.mark.asyncio
async def test_singleflight_cleans_up_on_exception_and_cancellation() -> None:
    sf = SingleFlight()
    attempts = 0

    async def flaky() -> str:
        nonlocal attempts
        attempts += 1
        await asyncio.sleep(0.01)
        if attempts == 1:
            raise RuntimeError("upstream failed")
        return "ok"

    with pytest.raises(RuntimeError, match="upstream failed"):
        await asyncio.gather(sf.do(("src", (1.0, 2.0)), flaky), sf.do(("src", (1.0, 2.0)), flaky))

    assert sf.in_flight_count() == 0
    assert await sf.do(("src", (1.0, 2.0)), flaky) == "ok"
    assert attempts == 2

    # Sibling waiter survives when one waiter is cancelled
    started = asyncio.Event()
    release = asyncio.Event()

    async def slow_op() -> str:
        started.set()
        await release.wait()
        return "completed"

    t1 = asyncio.create_task(sf.do(("slow", (1.0, 2.0)), slow_op))
    t2 = asyncio.create_task(sf.do(("slow", (1.0, 2.0)), slow_op))
    await started.wait()
    t1.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t1

    release.set()
    assert await t2 == "completed"
    assert sf.in_flight_count() == 0


def test_advisory_cache_shares_neighborhood_band_responses(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    llm_calls = 0
    grounded_json = json.dumps(
        {
            "headline": "High pollution alert (NAQI 318)",
            "advisory": (
                "PM2.5 is 142.3 µg/m³ across 4 active ground stations, "
                "with India NAQI 318, US EPA AQI 209, wind speed 2.8 m/s, and 2 upwind hotspots."
            ),
            "actions": [
                "Wear a sealed N95 mask outdoors.",
                "Move workouts indoors.",
                "Keep windows closed.",
            ],
        }
    )

    class FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {"candidates": [{"content": {"parts": [{"text": grounded_json}]}}]}

    class FakeClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> FakeResponse:
            nonlocal llm_calls
            llm_calls += 1
            return FakeResponse()

    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: FakeClient())

    base_payload = {
        "language": "en",
        "pm25_ug_m3": 142.3,
        "india_naqi": 318,
        "india_category": "Very Poor",
        "us_epa_aqi": 209,
        "us_category": "Very Unhealthy",
        "wind_speed_ms": 2.8,
        "upwind_hotspot_count": 2,
        "active_station_count": 4,
    }

    with TestClient(app) as client:
        res1 = client.post(
            "/api/v1/air/advisory",
            json={**base_payload, "lat": 12.9716, "lon": 77.5946},
        )
        res2 = client.post(
            "/api/v1/air/advisory",
            json={**base_payload, "lat": 12.9742, "lon": 77.5911},
        )

    assert res1.status_code == 200
    assert res2.status_code == 200
    assert res1.json()["generation_mode"] == "llm_verified"
    assert res2.json() == res1.json()
    assert llm_calls == 1


def test_advisory_per_ip_rate_limiter_respects_proxy_hops_and_returns_429(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(settings, "advisory_rate_limit_requests", 2)
    monkeypatch.setattr(settings, "advisory_rate_limit_window_seconds", 60)
    monkeypatch.setattr(settings, "trust_proxy_headers", True)
    monkeypatch.setattr(settings, "trusted_proxy_hops", 1)

    payload = {"language": "en", "pm25_ug_m3": 45.0, "india_naqi": 75}

    with TestClient(app) as client:
        # Leftmost spoofed IP changes each time, but Render-appended rightmost IP stays 203.0.113.10
        r1 = client.post(
            "/api/v1/air/advisory",
            json=payload,
            headers={"X-Forwarded-For": "1.1.1.1, 203.0.113.10"},
        )
        r2 = client.post(
            "/api/v1/air/advisory",
            json=payload,
            headers={"X-Forwarded-For": "2.2.2.2, 203.0.113.10"},
        )
        r3 = client.post(
            "/api/v1/air/advisory",
            json=payload,
            headers={"X-Forwarded-For": "3.3.3.3, 203.0.113.10"},
        )
        # Different real client IP is allowed independently
        r_other = client.post(
            "/api/v1/air/advisory",
            json=payload,
            headers={"X-Forwarded-For": "198.51.100.44"},
        )

    assert r1.status_code == 200
    assert r2.status_code == 200
    assert r3.status_code == 429
    assert int(r3.headers["Retry-After"]) >= 1
    assert r3.headers["Cache-Control"] == "no-store"
    assert r_other.status_code == 200


def test_sliding_window_rate_limiter_recovers_after_window() -> None:
    limiter = SlidingWindowRateLimiter()
    assert limiter.check("ip-1", max_requests=2, window_seconds=10, now=100.0).allowed is True
    assert limiter.check("ip-1", max_requests=2, window_seconds=10, now=102.0).allowed is True
    blocked = limiter.check("ip-1", max_requests=2, window_seconds=10, now=105.0)
    assert blocked.allowed is False
    assert blocked.retry_after_seconds >= 5
    # Once first timestamp (100.0) ages out past 110.0, request is allowed again
    assert limiter.check("ip-1", max_requests=2, window_seconds=10, now=111.0).allowed is True


@pytest.mark.asyncio
async def test_llm_429_triggers_cooldown_kill_switch(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    calls = 0

    class RateLimitedClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> Any:
            nonlocal calls
            calls += 1
            req = httpx.Request("POST", url)
            resp = httpx.Response(429, request=req, text="quota exceeded")
            raise httpx.HTTPStatusError("429 Too Many Requests", request=req, response=resp)

    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(settings, "llm_cooldown_seconds", 300.0)
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: RateLimitedClient())

    fg = FactGraph(
        pm25_ug_m3=142.3,
        india_naqi=318,
        india_category="Very Poor",
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=2.8,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=4,
        is_regional_estimate=False,
    )

    first = await generate_advisory(fg, "en")
    second = await generate_advisory(fg, "hi")

    assert first.generation_mode == "deterministic_fallback"
    assert first.fallback_reason == "provider_error"
    assert second.generation_mode == "deterministic_fallback"
    assert second.fallback_reason == "provider_error"
    assert calls == 1  # Second call short-circuited during cooldown without HTTP request


def test_cache_control_headers_and_cors_on_routes(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    async def fake_om(lat: float, lon: float) -> dict[str, Any]:
        return {
            "cache_hit": True,
            "air_quality": {"current": {"pm2_5": 18.0}},
            "weather": {"current": {"wind_speed_10m": 2.0, "wind_direction_10m": 90.0}},
        }

    async def fake_stations(lat: float, lon: float) -> list[Any]:
        return []

    async def fake_hotspots_wind(lat: float, lon: float, **kwargs: Any) -> dict[str, Any]:
        return {
            "count_50km": 0,
            "upwind_count": 0,
            "nearest_km": None,
            "max_frp_mw": None,
            "hotspots": [],
        }

    async def fake_hotspots(lat: float, lon: float, **kwargs: Any) -> list[Any]:
        return []

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", fake_om)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", fake_stations)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots_with_wind", fake_hotspots_wind)
    monkeypatch.setattr(routes, "fetch_nearby_hotspots", fake_hotspots)

    with TestClient(app) as client:
        health_res = client.get("/api/v1/health")
        air_res = client.get("/api/v1/air/current?lat=12.9716&lon=77.5946")
        hotspots_res = client.get("/api/v1/hotspots?lat=12.9716&lon=77.5946")
        adv_res = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "pm25_ug_m3": 18.0},
        )
        cors_res = client.options(
            "/api/v1/air/current",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "GET",
            },
        )

    assert health_res.headers["Cache-Control"] == "no-store"
    assert air_res.headers["Cache-Control"] == "public, max-age=60, s-maxage=300"
    assert hotspots_res.headers["Cache-Control"] == "public, max-age=60, s-maxage=300"
    assert adv_res.headers["Cache-Control"] == "no-store"
    assert cors_res.status_code == 200
    assert cors_res.headers.get("access-control-allow-origin") == "http://localhost:5173"


def test_advisory_cache_separates_distinct_factgraphs_in_same_cell_and_band(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    llm_calls = 0

    class FakeResponse:
        def __init__(self, pm25: float, naqi: int) -> None:
            self._payload = json.dumps(
                {
                    "headline": f"High pollution alert (NAQI {naqi})",
                    "advisory": (
                        f"PM2.5 is {pm25} µg/m³ across 4 active ground stations, "
                        f"with India NAQI {naqi}, US EPA AQI 209, wind speed 2.8 m/s, "
                        "and 2 upwind hotspots."
                    ),
                    "actions": [
                        "Wear a sealed N95 mask outdoors.",
                        "Move workouts indoors.",
                        "Keep windows closed.",
                    ],
                }
            )

        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {"candidates": [{"content": {"parts": [{"text": self._payload}]}}]}

    class FakeClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> FakeResponse:
            nonlocal llm_calls
            llm_calls += 1
            user_prompt = kwargs["json"]["contents"][0]["parts"][0]["text"]
            if '"pm25_ug_m3": 148.6' in user_prompt:
                return FakeResponse(148.6, 324)
            return FakeResponse(142.3, 318)

    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: FakeClient())

    base_payload = {
        "language": "en",
        "lat": 12.9716,
        "lon": 77.5946,
        "india_category": "Very Poor",
        "us_epa_aqi": 209,
        "us_category": "Very Unhealthy",
        "wind_speed_ms": 2.8,
        "upwind_hotspot_count": 2,
        "active_station_count": 4,
    }

    with TestClient(app) as client:
        res1 = client.post(
            "/api/v1/air/advisory",
            json={**base_payload, "pm25_ug_m3": 142.3, "india_naqi": 318},
        )
        res2 = client.post(
            "/api/v1/air/advisory",
            json={**base_payload, "pm25_ug_m3": 148.6, "india_naqi": 324},
        )

    assert res1.status_code == 200
    assert res2.status_code == 200
    assert res1.json()["verified_slots"]["pm25_ug_m3"] == 142.3
    assert res2.json()["verified_slots"]["pm25_ug_m3"] == 148.6
    assert "148.6" in res2.json()["advisory"]
    assert llm_calls == 2


def test_advisory_cache_prunes_expired_rows_on_write(
    isolated_sqlite: None,
) -> None:
    stale_ts = (datetime.now(UTC) - timedelta(minutes=45)).isoformat()
    with db.db_session() as conn:
        conn.execute(
            """
            INSERT INTO advisory_cache (cache_key, payload_json, fetched_at)
            VALUES (?, ?, ?)
            """,
            ("expired-key", "{}", stale_ts),
        )

    fg = FactGraph(
        pm25_ug_m3=50.0,
        india_naqi=83,
        india_category="Satisfactory",
        us_epa_aqi=137,
        us_category="Unhealthy for Sensitive Groups",
        wind_speed_ms=2.0,
        wind_direction_deg=90.0,
        upwind_hotspot_count=0,
        active_station_count=2,
        is_regional_estimate=False,
    )
    fresh_key = advisory_cache_key(fg, "en", lat=12.97, lon=77.59)
    save_cached_advisory(
        fresh_key,
        AdvisoryResult(
            language="en",
            headline="Satisfactory air quality (NAQI 83)",
            advisory="PM2.5 is 50.0 µg/m³ across 2 active ground stations.",
            actions=["Carry a mask near traffic.", "Monitor conditions.", "Keep hydrated."],
            verified_slots=fg.verified_slots_dict(),
            generation_mode="llm_verified",
            fallback_reason=None,
        ),
    )

    with db.db_session() as conn:
        rows = conn.execute("SELECT cache_key FROM advisory_cache").fetchall()
    keys = [row["cache_key"] for row in rows]
    assert "expired-key" not in keys
    assert fresh_key in keys


@pytest.mark.asyncio
async def test_mid_loop_cooldown_recheck_skips_second_provider_on_concurrent_429(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    calls: list[str] = []

    class Concurrent429Client:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> Any:
            calls.append(url)
            if "generativelanguage.googleapis.com" in url:
                # Simulate another concurrent request placing NVIDIA into cooldown mid-flight
                claimguard._provider_cooldown_until["nvidia"] = (
                    claimguard.time.monotonic() + 300.0
                )
                req = httpx.Request("POST", url)
                raise httpx.ConnectTimeout("timeout", request=req)
            pytest.fail("NVIDIA must be skipped mid-loop once its cooldown is active")

    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "nv-key")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: Concurrent429Client())

    fg = FactGraph(
        pm25_ug_m3=142.3,
        india_naqi=318,
        india_category="Very Poor",
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=2.8,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=4,
        is_regional_estimate=False,
    )
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "provider_error"
    assert len(calls) == 1
    assert "generativelanguage.googleapis.com" in calls[0]


@pytest.mark.asyncio
async def test_firms_uses_conservative_superset_radius_and_filters_to_caller_radius(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    captured_fetch_radii: list[float] = []

    async def fake_fetch_from_api(
        lat: float,
        lon: float,
        *,
        radius_km: float,
        days: int,
    ) -> list[dict[str, Any]]:
        captured_fetch_radii.append(radius_km)
        # Caller is at (28.614, 77.209); inside hotspot is ~5.5 km away, edge hotspot is ~11.1 km away
        return [
            {
                "latitude": 28.664,
                "longitude": 77.209,
                "brightness": 320.0,
                "frp": 8.0,
                "confidence": "h",
                "acq_date": "2026-12-17",
                "acq_time": "0800",
                "satellite": "NOAA-20",
                "distance_km": 6.0,
                "bearing_from_target_deg": 0.0,
                "is_upwind": False,
            },
            {
                "latitude": 28.714,
                "longitude": 77.209,
                "brightness": 310.0,
                "frp": 5.0,
                "confidence": "n",
                "acq_date": "2026-12-17",
                "acq_time": "0800",
                "satellite": "NOAA-20",
                "distance_km": 11.6,
                "bearing_from_target_deg": 0.0,
                "is_upwind": False,
            },
        ]

    monkeypatch.setattr(settings, "nasa_firms_map_key", "firms-key")
    monkeypatch.setattr(firms, "_fetch_from_api", fake_fetch_from_api)

    hotspots = await firms.fetch_nearby_hotspots(28.614, 77.209, radius_km=9.4, days=2)

    # math.ceil(9.4) + 2 = 12 km conservative superset passed upstream
    assert captured_fetch_radii == [12.0]
    # Only the 5.56 km hotspot within caller's 9.4 km radius is returned
    assert len(hotspots) == 1
    assert hotspots[0]["latitude"] == 28.664


def test_post_body_guard_rejects_over_32kb_with_413_and_quiet_500(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    oversized_body = json.dumps({"language": "en", "india_category": "A" * 33000})
    with TestClient(app) as client:
        res_413 = client.post(
            "/api/v1/air/advisory",
            content=oversized_body.encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
    assert res_413.status_code == 413
    assert res_413.json() == {"detail": "Request payload too large"}

    async def boom(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("secret internal failure /var/lib/secret")

    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", boom)
    with TestClient(app, raise_server_exceptions=False) as client:
        res_500 = client.get("/api/v1/air/current?lat=12.97&lon=77.59")
    assert res_500.status_code == 500
    assert res_500.json() == {"detail": "Internal server error."}
    assert "secret" not in res_500.text
    assert "Traceback" not in res_500.text


def test_bounded_rate_limiter_evicts_oldest_ip_entry() -> None:
    limiter = SlidingWindowRateLimiter(max_tracked_ips=2)
    assert limiter.check("ip-1", max_requests=5, window_seconds=60, now=10.0).allowed is True
    assert limiter.check("ip-2", max_requests=5, window_seconds=60, now=11.0).allowed is True
    # Touch ip-1 so ip-2 becomes the least-recently-seen entry
    assert limiter.check("ip-1", max_requests=5, window_seconds=60, now=12.0).allowed is True
    assert limiter.check("ip-3", max_requests=5, window_seconds=60, now=13.0).allowed is True

    assert limiter.tracked_ip_count() == 2
    assert "ip-2" not in limiter._buckets
    assert "ip-1" in limiter._buckets
    assert "ip-3" in limiter._buckets


@pytest.mark.asyncio
async def test_global_hourly_llm_cap_falls_back_to_deterministic(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    llm_calls = 0

    class CountingClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> Any:
            nonlocal llm_calls
            llm_calls += 1
            payload = json.dumps(
                {
                    "headline": "High pollution alert (NAQI 318)",
                    "advisory": (
                        "PM2.5 is 142.3 µg/m³ across 4 active ground stations, "
                        "with India NAQI 318, US EPA AQI 209, wind speed 2.8 m/s, "
                        "and 2 upwind hotspots."
                    ),
                    "actions": [
                        "Wear a sealed N95 mask outdoors.",
                        "Move workouts indoors.",
                        "Keep windows closed.",
                    ],
                }
            )

            class Resp:
                def raise_for_status(self) -> None:
                    return None

                def json(self) -> dict[str, Any]:
                    return {"candidates": [{"content": {"parts": [{"text": payload}]}}]}

            return Resp()

    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(settings, "llm_hourly_max_calls", 2)
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: CountingClient())

    fg = FactGraph(
        pm25_ug_m3=142.3,
        india_naqi=318,
        india_category="Very Poor",
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=2.8,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=4,
        is_regional_estimate=False,
    )

    r1 = await generate_advisory(fg, "en")
    r2 = await generate_advisory(fg, "en")
    r3 = await generate_advisory(fg, "en")

    assert r1.generation_mode == "llm_verified"
    assert r2.generation_mode == "llm_verified"
    assert r3.generation_mode == "deterministic_fallback"
    assert r3.fallback_reason == "provider_error"
    assert llm_calls == 2


@pytest.mark.asyncio
async def test_chunked_post_body_over_32kb_without_content_length_returns_413(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    async def chunked_payload() -> Any:
        yield b'{"language":"en","india_category":"'
        for _ in range(4):
            yield b"X" * 10_000
        yield b'"}'

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        res = await client.post(
            "/api/v1/air/advisory",
            content=chunked_payload(),
            headers={"Content-Type": "application/json"},
        )

    assert res.status_code == 413
    assert res.json() == {"detail": "Request payload too large"}


@pytest.mark.asyncio
async def test_openaq_retains_station_at_24_9_km_from_offset_target(
    monkeypatch: pytest.MonkeyPatch,
    isolated_sqlite: None,
) -> None:
    from app.core.fusion import haversine_km

    # Caller at (0.004, 0.0) rounds to grid cell (0.00, 0.00)
    # Station at 24.9 km north of (0.004, 0.0) is >25.3 km from (0.00, 0.00)
    station_24_9_lat = 0.004 + (24.9 / 111.195)
    station_25_4_lat = 0.004 + (25.4 / 111.195)
    assert 24.85 <= haversine_km(0.004, 0.0, station_24_9_lat, 0.0) <= 24.95
    assert haversine_km(0.0, 0.0, station_24_9_lat, 0.0) > 25.0
    assert haversine_km(0.004, 0.0, station_25_4_lat, 0.0) > 25.0

    measured_at = (datetime.now(UTC) - timedelta(minutes=10)).isoformat()
    captured_location_params: list[dict[str, Any]] = []

    class FakeOpenAQClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, **kwargs: Any) -> _SlowJsonResponse:
            if url.endswith("/latest"):
                sensor_id = 101 if "/1/" in url else 102
                return _SlowJsonResponse(
                    {
                        "results": [
                            {
                                "sensorsId": sensor_id,
                                "value": 31.5,
                                "datetime": {"utc": measured_at},
                            }
                        ]
                    }
                )
            captured_location_params.append(dict(kwargs.get("params", {})))
            return _SlowJsonResponse(
                {
                    "results": [
                        {
                            "id": 1,
                            "name": "Edge Station 24.9km",
                            "coordinates": {"latitude": station_24_9_lat, "longitude": 0.0},
                            "sensors": [{"id": 101, "parameter": {"id": 2}}],
                        },
                        {
                            "id": 2,
                            "name": "Outside Station 25.4km",
                            "coordinates": {"latitude": station_25_4_lat, "longitude": 0.0},
                            "sensors": [{"id": 102, "parameter": {"id": 2}}],
                        },
                    ]
                }
            )

    monkeypatch.setattr(settings, "openaq_api_key", "oaq-key")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", lambda **kwargs: FakeOpenAQClient())

    readings = await openaq.fetch_nearby_pm25_stations(0.004, 0.0, radius_km=25.0)

    assert len(captured_location_params) == 1
    assert "bbox" in captured_location_params[0]
    assert "radius" not in captured_location_params[0]
    assert [r.station_id for r in readings] == ["1"]


@pytest.mark.asyncio
async def test_singleflight_cancelling_one_caller_does_not_cancel_sibling() -> None:
    sf = SingleFlight()
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def upstream() -> str:
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        return "shared-result"

    caller_1 = asyncio.create_task(sf.do(("open_meteo", (12.97, 77.59)), upstream))
    caller_2 = asyncio.create_task(sf.do(("open_meteo", (12.97, 77.59)), upstream))

    await started.wait()
    caller_1.cancel()
    with pytest.raises(asyncio.CancelledError):
        await caller_1

    release.set()
    assert await caller_2 == "shared-result"
    assert calls == 1
    assert sf.in_flight_count() == 0
