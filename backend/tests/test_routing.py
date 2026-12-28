from __future__ import annotations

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
from app.core.fusion import StationReading
from app.main import app
from app.services import osrm as osrm_service


def _make_osrm_payload(routes_spec: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "code": "Ok",
        "routes": routes_spec,
    }


def _mock_open_meteo_bundle(pm25: float, *, cache_hit: bool = False) -> dict[str, Any]:
    return {
        "cache_hit": cache_hit,
        "air_quality": {"current": {"pm2_5": pm25}},
        "weather": {"current": {"wind_speed_10m": 2.5, "wind_direction_10m": 270.0}},
    }


def test_route_compare_validation_rejects_bad_coords_distances_and_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)

    with TestClient(app) as client:
        # Identical / <100 m points
        resp_close = client.get(
            "/api/v1/routes/compare",
            params={
                "origin_lat": 12.9716,
                "origin_lon": 77.5946,
                "dest_lat": 12.9719,
                "dest_lon": 77.5949,
                "mode": "foot",
            },
        )
        assert resp_close.status_code == 422

        # > 25 km apart (Bengaluru to Hosur ~35 km)
        resp_far = client.get(
            "/api/v1/routes/compare",
            params={
                "origin_lat": 12.9716,
                "origin_lon": 77.5946,
                "dest_lat": 12.7409,
                "dest_lon": 77.8253,
                "mode": "bike",
            },
        )
        assert resp_far.status_code == 422

        # Bad mode
        resp_mode = client.get(
            "/api/v1/routes/compare",
            params={
                "origin_lat": 12.9716,
                "origin_lon": 77.5946,
                "dest_lat": 12.9352,
                "dest_lon": 77.6245,
                "mode": "car",
            },
        )
        assert resp_mode.status_code == 422

        # Out-of-range, NaN, inf, and boolean
        for bad_params in (
            {
                "origin_lat": 95.0,
                "origin_lon": 77.59,
                "dest_lat": 12.93,
                "dest_lon": 77.62,
                "mode": "foot",
            },
            {
                "origin_lat": "nan",
                "origin_lon": 77.59,
                "dest_lat": 12.93,
                "dest_lon": 77.62,
                "mode": "foot",
            },
            {
                "origin_lat": 12.97,
                "origin_lon": "inf",
                "dest_lat": 12.93,
                "dest_lon": 77.62,
                "mode": "foot",
            },
            {
                "origin_lat": "true",
                "origin_lon": 77.59,
                "dest_lat": 12.93,
                "dest_lon": 77.62,
                "mode": "foot",
            },
        ):
            resp_bad = client.get("/api/v1/routes/compare", params=bad_params)
            assert resp_bad.status_code == 422


def test_linestring_sampling_and_grid_cell_deduplication() -> None:
    coords = [
        (77.5900, 12.9700),
        (77.6000, 12.9700),
        (77.6100, 12.9800),
        (77.6200, 12.9900),
    ]
    pts_short = osrm_service.sample_linestring_points(coords, sample_count=3)
    assert len(pts_short) == 3
    assert pts_short[0] == (12.97, 77.59)
    assert pts_short[-1] == (12.99, 77.62)

    pts_five = osrm_service.sample_linestring_points(coords, sample_count=5)
    assert len(pts_five) == 5

    # Two routes sharing start/end and falling in overlapping 2-decimal cells
    r1 = [(12.971, 77.591), (12.972, 77.592), (12.984, 77.612)]
    r2 = [(12.973, 77.593), (12.961, 77.604), (12.983, 77.613)]
    cells = osrm_service.order_unique_cells_for_routes([r1, r2])
    assert len(cells) == len(set(cells))
    assert (12.97, 77.59) in cells
    assert (12.98, 77.61) in cells
    assert (12.96, 77.60) in cells


@pytest.mark.asyncio
async def test_osrm_cache_ttl_pruning_and_exact_precision_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "osrm_cache.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "osrm_min_interval_seconds", 0.0)
    monkeypatch.setattr(settings, "osrm_foot_base_url", "https://osrm-foot.test")
    monkeypatch.setattr(settings, "osrm_user_agent", "BrisaTestAgent/9.9")
    monkeypatch.setattr(settings, "osrm_alternatives_count", 2)
    osrm_service.reset_osrm_throttle_for_tests()
    db.init_db()

    # Seed an expired row that must be pruned on next write
    stale_time = (datetime.now(UTC) - timedelta(minutes=120)).isoformat()
    with db.db_session() as conn:
        conn.execute(
            "INSERT INTO osrm_cache (cache_key, payload_json, fetched_at) VALUES (?, ?, ?)",
            ("osrm:foot:10.00000,70.00000:10.01000,70.01000", "[]", stale_time),
        )

    calls: list[tuple[str, str, dict[str, Any] | None]] = []
    sample_payload = _make_osrm_payload(
        [
            {
                "distance": 4200.0,
                "duration": 3100.0,
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[77.5946, 12.9716], [77.6100, 12.9500], [77.6245, 12.9352]],
                },
            }
        ]
    )

    class FakeResponse:
        status_code = 200

        def json(self) -> dict[str, Any]:
            return sample_payload

    class FakeAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(
            self,
            url: str,
            params: dict[str, Any] | None = None,
            headers: dict[str, str] | None = None,
        ) -> FakeResponse:
            ua = (headers or {}).get("User-Agent", "")
            calls.append((url, ua, params))
            return FakeResponse()

    monkeypatch.setattr(osrm_service.httpx, "AsyncClient", FakeAsyncClient)

    routes1, hit1 = await osrm_service.fetch_osrm_routes(
        12.97161, 77.59461, 12.93521, 77.62451, mode="foot", cache_minutes=30
    )
    assert hit1 is False
    assert len(routes1) == 1
    assert len(calls) == 1
    assert calls[0][0] == "https://osrm-foot.test/route/v1/foot/77.59461,12.97161;77.62451,12.93521"
    assert calls[0][1] == "BrisaTestAgent/9.9"
    assert calls[0][2] is not None
    assert calls[0][2]["alternatives"] == "2"

    # Coords rounding to the same 5-decimal OSRM precision hit cache without HTTP
    routes2, hit2 = await osrm_service.fetch_osrm_routes(
        12.971614, 77.594614, 12.935214, 77.624514, mode="foot", cache_minutes=30
    )
    assert hit2 is True
    assert len(routes2) == 1
    assert len(calls) == 1

    # Origins ~150 m apart must NOT collide on cache key
    routes3, hit3 = await osrm_service.fetch_osrm_routes(
        12.97296, 77.59461, 12.93521, 77.62451, mode="foot", cache_minutes=30
    )
    assert hit3 is False
    assert len(routes3) == 1
    assert len(calls) == 2

    # Expired row should have been pruned
    with db.db_session() as conn:
        stale_row = conn.execute(
            "SELECT 1 FROM osrm_cache WHERE cache_key = ?",
            ("osrm:foot:10.00000,70.00000:10.01000,70.01000",),
        ).fetchone()
        assert stale_row is None


@pytest.mark.asyncio
async def test_osrm_throttle_enforces_min_interval(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "osrm_throttle.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "osrm_min_interval_seconds", 1.0)
    monkeypatch.setattr(settings, "osrm_bike_base_url", "https://osrm-bike.test")
    monkeypatch.setattr(settings, "osrm_user_agent", "BrisaThrottleAgent/1.0")
    osrm_service.reset_osrm_throttle_for_tests()
    db.init_db()

    clock = {"t": 100.0}
    sleeps: list[float] = []
    seen_requests: list[tuple[str, str]] = []

    def fake_monotonic() -> float:
        return clock["t"]

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)
        clock["t"] += delay

    monkeypatch.setattr(osrm_service.time, "monotonic", fake_monotonic)
    monkeypatch.setattr(osrm_service.asyncio, "sleep", fake_sleep)

    class FakeResponse:
        status_code = 200

        def json(self) -> dict[str, Any]:
            return _make_osrm_payload(
                [
                    {
                        "distance": 1500.0,
                        "duration": 360.0,
                        "geometry": {
                            "type": "LineString",
                            "coordinates": [[77.59, 12.97], [77.60, 12.98]],
                        },
                    }
                ]
            )

    class FakeAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(
            self,
            url: str,
            headers: dict[str, str] | None = None,
            **kwargs: Any,
        ) -> FakeResponse:
            seen_requests.append((url, (headers or {}).get("User-Agent", "")))
            return FakeResponse()

    monkeypatch.setattr(osrm_service.httpx, "AsyncClient", FakeAsyncClient)

    await osrm_service.fetch_osrm_routes(12.971, 77.591, 12.981, 77.601, mode="bike")
    # Advance only 0.25s before second uncached request -> should sleep 0.75s
    clock["t"] += 0.25
    await osrm_service.fetch_osrm_routes(12.971, 77.591, 12.991, 77.611, mode="bike")
    assert len(sleeps) == 1
    assert sleeps[0] == pytest.approx(0.75, abs=1e-6)
    assert seen_requests == [
        ("https://osrm-bike.test/route/v1/bike/77.59100,12.97100;77.60100,12.98100", "BrisaThrottleAgent/1.0"),
        ("https://osrm-bike.test/route/v1/bike/77.59100,12.97100;77.61100,12.99100", "BrisaThrottleAgent/1.0"),
    ]


@pytest.mark.asyncio
async def test_osrm_upstream_timeout_and_429_raise_clean_errors(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "osrm_err.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "osrm_min_interval_seconds", 0.0)
    osrm_service.reset_osrm_throttle_for_tests()
    db.init_db()

    class TimeoutClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, *args: Any, **kwargs: Any) -> Any:
            raise httpx.ReadTimeout("upstream timed out")

    monkeypatch.setattr(osrm_service.httpx, "AsyncClient", TimeoutClient)
    with pytest.raises(osrm_service.OsrmRoutingError) as exc_info:
        await osrm_service.fetch_osrm_routes(12.97, 77.59, 12.94, 77.62, mode="foot")
    assert exc_info.value.status_code == 504

    class RateLimitedResponse:
        status_code = 429

        def json(self) -> dict[str, Any]:
            return {}

    class RateLimitedClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, *args: Any, **kwargs: Any) -> RateLimitedResponse:
            return RateLimitedResponse()

    monkeypatch.setattr(osrm_service.httpx, "AsyncClient", RateLimitedClient)
    with pytest.raises(osrm_service.OsrmRoutingError) as rate_exc:
        await osrm_service.fetch_osrm_routes(12.97, 77.59, 12.94, 77.62, mode="foot")
    assert rate_exc.value.status_code == 503


def test_compare_routes_multi_route_dose_math_cap_and_headers(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "compare_multi.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(main, "init_db", db.init_db)
    db.init_db()

    # 4 routes returned by OSRM (should be capped at 3), spanning > 4 unique 2-decimal cells
    mock_osrm_routes = [
        # Route 0: Fast & shorter (30 min = 1800s), passes through high PM2.5 cell (12.95, 77.61)
        osrm_service.OsrmRoute(
            distance_m=3000.0,
            duration_s=1800.0,
            coordinates=[(77.59, 12.97), (77.61, 12.95), (77.63, 12.93)],
        ),
        # Route 1: Cleanest detour (36 min = 2160s), passes through clean cell (12.97, 77.63)
        osrm_service.OsrmRoute(
            distance_m=3600.0,
            duration_s=2160.0,
            coordinates=[(77.59, 12.97), (77.63, 12.97), (77.63, 12.93)],
        ),
        # Route 2: Moderate alternative spanning extra uncached cells (tests 4-cell cap)
        osrm_service.OsrmRoute(
            distance_m=4200.0,
            duration_s=2400.0,
            coordinates=[(77.59, 12.97), (77.64, 12.96), (77.65, 12.94), (77.63, 12.93)],
        ),
        # Route 3: 4th route that must be dropped by 3-route cap
        osrm_service.OsrmRoute(
            distance_m=4800.0,
            duration_s=2700.0,
            coordinates=[(77.59, 12.97), (77.57, 12.94), (77.63, 12.93)],
        ),
    ][:3]

    async def fake_fetch_osrm(*args: Any, **kwargs: Any) -> tuple[list[osrm_service.OsrmRoute], bool]:
        return mock_osrm_routes, False

    cell_pm25_map = {
        (12.97, 77.59): 100.0,
        (12.93, 77.63): 100.0,
        (12.95, 77.61): 160.0,  # Polluted arterial midpoint
        (12.97, 77.63): 20.0,   # Clean park detour midpoint
        (12.96, 77.64): 110.0,
        (12.94, 77.65): 110.0,
    }
    fetched_cells: list[tuple[float, float]] = []

    async def fake_open_meteo(lat: float, lon: float) -> dict[str, Any]:
        cell = db.grid_cell(lat, lon)
        fetched_cells.append(cell)
        return _mock_open_meteo_bundle(cell_pm25_map.get(cell, 90.0), cache_hit=False)

    async def fake_stations(lat: float, lon: float) -> list[StationReading]:
        cell = db.grid_cell(lat, lon)
        return [
            StationReading(
                station_id=f"s-{cell[0]}-{cell[1]}",
                station_name="Station",
                lat=lat,
                lon=lon,
                pm25_ug_m3=cell_pm25_map.get(cell, 90.0),
                age_hours=0.2,
            )
        ]

    monkeypatch.setattr(routes, "fetch_osrm_routes", fake_fetch_osrm)
    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", fake_open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", fake_stations)

    with TestClient(app) as client:
        resp = client.get(
            "/api/v1/routes/compare",
            params={
                "origin_lat": 12.97,
                "origin_lon": 77.59,
                "dest_lat": 12.93,
                "dest_lon": 77.63,
                "mode": "foot",
            },
        )

    assert resp.status_code == 200
    assert resp.headers.get("Cache-Control") == "public, max-age=60, s-maxage=300"
    data = resp.json()

    assert data["mode"] == "foot"
    assert data["ventilation_l_min"] == 22.0
    assert data["who_daily_budget_ug"] == 300.0
    assert data["alternatives_available"] is True
    assert len(data["routes"]) == 3
    assert len(fetched_cells) <= 4  # Enforces max 4 uncached grid lookups

    by_id = {r["id"]: r for r in data["routes"]}
    fastest = by_id[data["fastest_route_id"]]
    cleanest = by_id[data["cleanest_route_id"]]
    assert fastest["id"] == "route-0"
    assert fastest["is_fastest"] is True
    assert cleanest["id"] == "route-1"
    assert cleanest["is_cleanest"] is True

    # Verify exact exposurePhysics.ts dose parity: inhaled = avg_pm25 * (22 * duration_min / 1000)
    expected_inhaled_fast = fastest["avg_pm25_ug_m3"] * (22.0 * fastest["duration_min"] / 1000.0)
    assert fastest["inhaled_ug_pm25"] == pytest.approx(expected_inhaled_fast, abs=0.05)
    assert fastest["who_daily_dose_pct"] == pytest.approx(
        (fastest["inhaled_ug_pm25"] / 300.0) * 100.0,
        abs=0.1,
    )
    assert data["extra_duration_min"] == 6.0
    assert data["dose_reduction_pct"] > 0.0
    assert data["source_type"] == "live_fused"


def test_compare_routes_single_route_bike_mode_and_cached_source(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "compare_single.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(main, "init_db", db.init_db)
    db.init_db()

    # Pre-seed SQLite open_meteo_snapshots so cells resolve from cache
    now_iso = datetime.now(UTC).isoformat()
    with db.db_session() as conn:
        for c_lat, c_lon in [(12.97, 77.59), (12.95, 77.61), (12.93, 77.63)]:
            conn.execute(
                "INSERT INTO open_meteo_snapshots (cache_key, lat, lon, payload_json, fetched_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    f"om:{c_lat:.2f}:{c_lon:.2f}",
                    c_lat,
                    c_lon,
                    json.dumps(_mock_open_meteo_bundle(60.0)),
                    now_iso,
                ),
            )

    async def fake_fetch_osrm(*args: Any, **kwargs: Any) -> tuple[list[osrm_service.OsrmRoute], bool]:
        return [
            osrm_service.OsrmRoute(
                distance_m=5200.0,
                duration_s=1200.0,  # 20 min bike ride
                coordinates=[(77.59, 12.97), (77.61, 12.95), (77.63, 12.93)],
            )
        ], True

    async def fake_open_meteo(lat: float, lon: float) -> dict[str, Any]:
        return _mock_open_meteo_bundle(60.0, cache_hit=True)

    async def fake_stations(lat: float, lon: float) -> list[StationReading]:
        return [
            StationReading("s1", "S1", lat, lon, pm25_ug_m3=50.0, age_hours=0.3),
        ]

    monkeypatch.setattr(routes, "fetch_osrm_routes", fake_fetch_osrm)
    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", fake_open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", fake_stations)

    with TestClient(app) as client:
        resp = client.get(
            "/api/v1/routes/compare",
            params={
                "origin_lat": 12.97,
                "origin_lon": 77.59,
                "dest_lat": 12.93,
                "dest_lon": 77.63,
                "mode": "bike",
            },
        )

    assert resp.status_code == 200
    data = resp.json()
    assert data["mode"] == "bike"
    assert data["ventilation_l_min"] == 55.0
    assert data["alternatives_available"] is False
    assert data["extra_duration_min"] == 0.0
    assert data["dose_reduction_pct"] == 0.0
    assert data["osrm_cache_hit"] is True
    assert data["source_type"] == "cached"
    assert len(data["routes"]) == 1
    route0 = data["routes"][0]
    assert route0["is_fastest"] is True
    assert route0["is_cleanest"] is True
    # 50 ug/m3 * (55 L/min * 20 min / 1000) = 55.0 ug inhaled -> 18.3% of 300 ug
    assert route0["inhaled_ug_pm25"] == pytest.approx(55.0, abs=0.05)
    assert route0["who_daily_dose_pct"] == pytest.approx(18.3, abs=0.1)


def test_parse_osrm_routes_caps_at_three_distinct_routes() -> None:
    payload = _make_osrm_payload(
        [
            {
                "distance": 1000 + i * 100,
                "duration": 600 + i * 60,
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[77.59, 12.97], [77.60 + i * 0.005, 12.96], [77.62, 12.94]],
                },
            }
            for i in range(5)
        ]
    )
    parsed = osrm_service.parse_osrm_routes(payload)
    assert len(parsed) == 3


def test_parse_osrm_routes_rejects_non_string_code_with_502() -> None:
    with pytest.raises(osrm_service.OsrmRoutingError) as exc_info:
        osrm_service.parse_osrm_routes({"code": [], "routes": []})
    assert exc_info.value.status_code == 502


@pytest.mark.asyncio
@pytest.mark.parametrize("osrm_code", ["NoRoute", "NoSegment"])
async def test_osrm_http_400_no_route_maps_to_422(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    osrm_code: str,
) -> None:
    db_path = tmp_path / "osrm_400.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "osrm_min_interval_seconds", 0.0)
    osrm_service.reset_osrm_throttle_for_tests()
    db.init_db()

    class NoRouteResponse:
        status_code = 400

        def json(self) -> dict[str, Any]:
            return {"code": osrm_code, "message": "Impossible route between points"}

    class FakeAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, *args: Any, **kwargs: Any) -> NoRouteResponse:
            return NoRouteResponse()

    monkeypatch.setattr(osrm_service.httpx, "AsyncClient", FakeAsyncClient)
    with pytest.raises(osrm_service.OsrmRoutingError) as exc_info:
        await osrm_service.fetch_osrm_routes(12.97, 77.59, 12.94, 77.62, mode="foot")
    assert exc_info.value.status_code == 422


@pytest.mark.asyncio
async def test_osrm_post_miss_sqlite_recheck_reports_cache_hit_true(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "osrm_recheck.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "osrm_min_interval_seconds", 0.0)
    osrm_service.reset_osrm_throttle_for_tests()
    db.init_db()

    key = osrm_service.osrm_cache_key("foot", 12.97, 77.59, 12.94, 77.62)
    seeded = [
        osrm_service.OsrmRoute(
            distance_m=2100.0,
            duration_s=1500.0,
            coordinates=[(77.59, 12.97), (77.62, 12.94)],
        )
    ]
    osrm_service._save_cached_routes(key, seeded, max_age_minutes=30)

    # Simulate initial miss followed by post-miss recheck hit inside singleflight callback
    real_get = osrm_service._get_cached_routes
    calls = {"count": 0}

    def fake_get(cache_key: str, max_age_minutes: int) -> list[osrm_service.OsrmRoute] | None:
        calls["count"] += 1
        if calls["count"] == 1:
            return None
        return real_get(cache_key, max_age_minutes)

    def unexpected_http(*args: Any, **kwargs: Any) -> Any:
        pytest.fail("HTTP client must not be called when post-miss recheck hits SQLite")

    monkeypatch.setattr(osrm_service, "_get_cached_routes", fake_get)
    monkeypatch.setattr(osrm_service.httpx, "AsyncClient", unexpected_http)

    routes_out, cache_hit = await osrm_service.fetch_osrm_routes(
        12.97, 77.59, 12.94, 77.62, mode="foot"
    )
    assert cache_hit is True
    assert len(routes_out) == 1
    assert calls["count"] == 2


def test_sample_linestring_points_crosses_antimeridian_cleanly() -> None:
    pts = osrm_service.sample_linestring_points(
        [(179.9, 10.0), (-179.9, 10.0)],
        sample_count=3,
    )
    assert len(pts) == 3
    mid_lat, mid_lon = pts[1]
    assert mid_lat == pytest.approx(10.0, abs=1e-5)
    assert -180.0 <= mid_lon <= 180.0
    assert abs(mid_lon) == pytest.approx(180.0, abs=0.05)


def test_compare_routes_openaq_timeout_falls_back_to_open_meteo_and_enforces_4_cell_cap(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "compare_resilience.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(main, "init_db", db.init_db)
    db.init_db()

    # Pre-seed 5th cell (12.96, 77.64) in SQLite, then expire it right after probe
    now_iso = datetime.now(UTC).isoformat()
    with db.db_session() as conn:
        conn.execute(
            "INSERT INTO open_meteo_snapshots (cache_key, lat, lon, payload_json, fetched_at) "
            "VALUES (?, ?, ?, ?, ?)",
            ("om:12.96:77.64", 12.96, 77.64, json.dumps(_mock_open_meteo_bundle(42.0)), now_iso),
        )

    mock_osrm_routes = [
        osrm_service.OsrmRoute(
            distance_m=3000.0,
            duration_s=1800.0,
            coordinates=[(77.59, 12.97), (77.61, 12.95), (77.63, 12.93)],
        ),
        osrm_service.OsrmRoute(
            distance_m=3600.0,
            duration_s=2160.0,
            coordinates=[(77.59, 12.97), (77.63, 12.97), (77.63, 12.93)],
        ),
        osrm_service.OsrmRoute(
            distance_m=4200.0,
            duration_s=2400.0,
            coordinates=[(77.59, 12.97), (77.64, 12.96), (77.65, 12.94), (77.63, 12.93)],
        ),
    ]

    async def fake_fetch_osrm(*args: Any, **kwargs: Any) -> tuple[list[osrm_service.OsrmRoute], bool]:
        return mock_osrm_routes, False

    live_open_meteo_calls: list[tuple[float, float]] = []

    async def fake_open_meteo(lat: float, lon: float) -> dict[str, Any]:
        cell = db.grid_cell(lat, lon)
        live_open_meteo_calls.append(cell)
        return _mock_open_meteo_bundle(55.0, cache_hit=False)

    async def failing_openaq(lat: float, lon: float) -> list[StationReading]:
        raise httpx.ReadTimeout("OpenAQ timed out")

    # Even if get_cached_open_meteo_bundle expires mid-loop, reused preloaded bundle prevents a 5th live call
    real_get_cached = routes.get_cached_open_meteo_bundle

    def probe_once_then_expire(lat: float, lon: float) -> dict[str, Any] | None:
        res = real_get_cached(lat, lon)
        if res is not None:
            with db.db_session() as conn:
                conn.execute("DELETE FROM open_meteo_snapshots")
        return res

    monkeypatch.setattr(routes, "get_cached_open_meteo_bundle", probe_once_then_expire)
    monkeypatch.setattr(routes, "fetch_osrm_routes", fake_fetch_osrm)
    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", fake_open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", failing_openaq)

    with TestClient(app) as client:
        resp = client.get(
            "/api/v1/routes/compare",
            params={
                "origin_lat": 12.97,
                "origin_lon": 77.59,
                "dest_lat": 12.93,
                "dest_lon": 77.63,
                "mode": "foot",
            },
        )

    assert resp.status_code == 200
    assert len(live_open_meteo_calls) == 4
    data = resp.json()
    assert any(
        pt["pm25_ug_m3"] == 42.0 for pt in data["routes"][2]["sampled_points"]
    )
    assert data["routes"][0]["avg_pm25_ug_m3"] > 0.0
    assert "openstreetmap.org/fixthemap" in data["attribution"]
    assert data["map_fix_url"] == "https://www.openstreetmap.org/fixthemap"


def test_compare_routes_resolves_uncached_cells_in_parallel_and_rate_limits(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import asyncio

    db_path = tmp_path / "compare_parallel.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "routes_rate_limit_requests", 1)
    monkeypatch.setattr(main, "init_db", db.init_db)
    db.init_db()
    routes.routes_rate_limiter.clear()

    mock_osrm_routes = [
        osrm_service.OsrmRoute(
            distance_m=3000.0,
            duration_s=1800.0,
            coordinates=[(77.59, 12.97), (77.61, 12.95), (77.63, 12.93)],
        ),
        osrm_service.OsrmRoute(
            distance_m=3600.0,
            duration_s=2160.0,
            coordinates=[(77.59, 12.97), (77.63, 12.97), (77.63, 12.93)],
        ),
    ]

    async def fake_fetch_osrm(*args: Any, **kwargs: Any) -> tuple[list[osrm_service.OsrmRoute], bool]:
        return mock_osrm_routes, False

    all_started = asyncio.Event()
    in_flight = 0
    max_in_flight = 0

    async def concurrent_open_meteo(lat: float, lon: float) -> dict[str, Any]:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        if in_flight == 4:
            all_started.set()
        await asyncio.wait_for(all_started.wait(), timeout=1.0)
        in_flight -= 1
        return _mock_open_meteo_bundle(35.0, cache_hit=False)

    async def empty_stations(lat: float, lon: float) -> list[StationReading]:
        return []

    monkeypatch.setattr(routes, "fetch_osrm_routes", fake_fetch_osrm)
    monkeypatch.setattr(routes, "fetch_open_meteo_bundle", concurrent_open_meteo)
    monkeypatch.setattr(routes, "fetch_nearby_pm25_stations", empty_stations)

    params = {
        "origin_lat": 12.97,
        "origin_lon": 77.59,
        "dest_lat": 12.93,
        "dest_lon": 77.63,
        "mode": "foot",
    }
    with TestClient(app) as client:
        resp = client.get("/api/v1/routes/compare", params=params)
        limited = client.get("/api/v1/routes/compare", params=params)

    assert resp.status_code == 200
    assert max_in_flight == 4
    assert limited.status_code == 429
    assert "Retry-After" in limited.headers
