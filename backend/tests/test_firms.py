from __future__ import annotations

from typing import Any, Self

import httpx
import pytest

from app.config import settings
from app.db import init_db
from app.services import firms


@pytest.fixture
def sqlite_cache(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'test.db'}")
    init_db()


class FakeResponse:
    def __init__(self, text: str, error: Exception | None = None) -> None:
        self.text = text
        self.error = error

    def raise_for_status(self) -> None:
        if self.error is not None:
            raise self.error


class FakeClient:
    def __init__(self, responses: list[FakeResponse]) -> None:
        self.responses = iter(responses)
        self.calls = 0

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: object) -> None:
        return None

    async def get(self, *args: object, **kwargs: object) -> FakeResponse:
        self.calls += 1
        return next(self.responses)


def _csv_rows() -> str:
    return (
        "latitude,longitude,brightness,frp,confidence,acq_date,acq_time,satellite\n"
        "28.614,77.209,301.2,2.1,n,2026-12-16,0831,NOAA-20\n"
        "28.664,77.209,320.5,4.2,h,2026-12-16,0830,NOAA-20\n"
        "29.214,77.209,310.0,8.0,l,2026-12-16,0832,NOAA-20"
    )


@pytest.mark.asyncio
async def test_missing_map_key_returns_empty_without_network(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unexpected_client(**kwargs: object) -> None:
        pytest.fail("HTTP client must not be constructed without a FIRMS key")

    monkeypatch.setattr(settings, "nasa_firms_map_key", "")
    monkeypatch.setattr(firms.httpx, "AsyncClient", unexpected_client)

    assert await firms.fetch_nearby_hotspots(28.614, 77.209) == []


@pytest.mark.asyncio
async def test_csv_parsing_radius_ordering_and_bearing(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    client = FakeClient([FakeResponse(_csv_rows())])
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    hotspots = await firms.fetch_nearby_hotspots(
        28.614,
        77.209,
        radius_km=50,
    )

    # First two are within ~50km (0km and ~5.5km), third is ~66km away
    assert len(hotspots) == 2
    assert hotspots[0]["distance_km"] < hotspots[1]["distance_km"]
    assert all(hotspot["distance_km"] <= 50 for hotspot in hotspots)
    # First hotspot is at same coords as target, bearing ~0 (North)
    assert hotspots[0]["bearing_from_target_deg"] == pytest.approx(0, abs=1)
    assert hotspots[0]["brightness"] == 301.2
    assert hotspots[0]["frp"] == 2.1
    assert hotspots[0]["confidence"] == "n"
    assert hotspots[0]["acq_date"] == "2026-12-16"
    assert hotspots[0]["acq_time"] == "0831"
    assert hotspots[0]["satellite"] == "NOAA-20"
    assert hotspots[1]["brightness"] == 320.5


def test_radius_boundary_is_inclusive() -> None:
    center_lat, center_lon = 28.614, 77.209
    hotspot_lat, hotspot_lon = 28.664, 77.209
    radius = firms.haversine_km(
        center_lat,
        center_lon,
        hotspot_lat,
        hotspot_lon,
    )
    csv_data = (
        "latitude,longitude,brightness,frp,confidence,acq_date,acq_time,satellite\n"
        f"{hotspot_lat},{hotspot_lon},320.5,4.2,h,2026-12-16,0830,NOAA-20"
    )

    included = firms._parse_hotspots(
        csv_data,
        lat=center_lat,
        lon=center_lon,
        radius_km=radius,
    )
    excluded = firms._parse_hotspots(
        csv_data,
        lat=center_lat,
        lon=center_lon,
        radius_km=radius - 0.01,
    )

    assert len(included) == 1
    assert excluded == []


@pytest.mark.asyncio
async def test_sqlite_cache_hit_skips_second_http_request(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    client = FakeClient([FakeResponse(_csv_rows())])
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    first = await firms.fetch_nearby_hotspots(28.614, 77.209, radius_km=50)
    second = await firms.fetch_nearby_hotspots(28.614, 77.209, radius_km=50)

    assert first == second
    assert len(second) == 2
    assert client.calls == 1


@pytest.mark.asyncio
async def test_malformed_csv_returns_empty_list(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    client = FakeClient([FakeResponse("not a FIRMS CSV\nservice unavailable")])
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    assert await firms.fetch_nearby_hotspots(28.614, 77.209) == []


@pytest.mark.asyncio
async def test_malformed_csv_is_not_cached(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    with pytest.raises(ValueError):
        firms._parse_hotspots("", lat=28.614, lon=77.209, radius_km=50)
    with pytest.raises(ValueError):
        firms._parse_hotspots(
            "not a FIRMS CSV\nservice unavailable",
            lat=28.614,
            lon=77.209,
            radius_km=50,
        )

    client = FakeClient(
        [
            FakeResponse("Invalid MAP_KEY."),
            FakeResponse(_csv_rows()),
        ]
    )
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    first = await firms.fetch_nearby_hotspots(28.614, 77.209, radius_km=50)
    second = await firms.fetch_nearby_hotspots(28.614, 77.209, radius_km=50)

    assert first == []
    assert len(second) == 2
    assert client.calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        httpx.TimeoutException("request timed out"),
        httpx.HTTPStatusError(
            "500 Server Error",
            request=httpx.Request("GET", "https://firms.example"),
            response=httpx.Response(500),
        ),
    ],
)
async def test_http_errors_return_empty_list(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
    failure: Exception,
) -> None:
    client = FakeClient([FakeResponse("", failure)])
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    assert await firms.fetch_nearby_hotspots(28.614, 77.209) == []


@pytest.mark.asyncio
async def test_fetch_nearby_hotspots_with_wind_upwind_flag(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    csv_data = (
        "latitude,longitude,brightness,frp,confidence,acq_date,acq_time,satellite\n"
        "28.664,77.209,320.5,4.2,h,2026-12-16,0830,NOAA-20\n"
        "28.564,77.209,310.0,2.1,n,2026-12-16,0831,NOAA-20\n"
    )
    client = FakeClient([FakeResponse(csv_data)])
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    # Wind FROM North (0 deg) -> blowing South
    # Hotspot at 28.664 (North of target 28.614) should be upwind
    # Hotspot at 28.564 (South of target) should be downwind
    result = await firms.fetch_nearby_hotspots_with_wind(
        28.614, 77.209, radius_km=50.0, days=1, wind_from_deg=0.0
    )

    assert result["count_50km"] == 2
    assert result["upwind_count"] == 1
    upwind_hotspots = [h for h in result["hotspots"] if h["is_upwind"]]
    assert len(upwind_hotspots) == 1
    assert upwind_hotspots[0]["latitude"] == 28.664


@pytest.mark.asyncio
async def test_fetch_nearby_hotspots_summary_fields(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    csv_data = (
        "latitude,longitude,brightness,frp,confidence,acq_date,acq_time,satellite\n"
        "28.614,77.209,301.2,2.1,n,2026-12-16,0831,NOAA-20\n"
        "28.664,77.209,320.5,4.2,h,2026-12-16,0830,NOAA-20\n"
    )
    client = FakeClient([FakeResponse(csv_data)])
    monkeypatch.setattr(settings, "nasa_firms_map_key", "test-map-key")
    monkeypatch.setattr(firms.httpx, "AsyncClient", lambda **kwargs: client)

    result = await firms.fetch_nearby_hotspots_with_wind(
        28.614, 77.209, radius_km=50.0, days=1
    )

    assert result["count_50km"] == 2
    assert result["nearest_km"] == 0.0
    assert result["max_frp_mw"] == 4.2


@pytest.mark.asyncio
async def test_haversine_km() -> None:
    dist = firms.haversine_km(0.0, 0.0, 1.0, 0.0)
    assert 110.0 <= dist <= 112.0
    assert firms.haversine_km(12.97, 77.59, 12.97, 77.59) == 0.0


@pytest.mark.asyncio
async def test_bearing_deg() -> None:
    assert firms.bearing_deg(0.0, 0.0, 1.0, 0.0) == pytest.approx(0.0, abs=0.1)
    assert firms.bearing_deg(0.0, 0.0, 0.0, 1.0) == pytest.approx(90.0, abs=0.1)
    assert firms.bearing_deg(0.0, 0.0, -1.0, 0.0) == pytest.approx(180.0, abs=0.1)
    assert firms.bearing_deg(0.0, 0.0, 0.0, -1.0) == pytest.approx(270.0, abs=0.1)
