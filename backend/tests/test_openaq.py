from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any, Self

import httpx
import pytest

from app.config import settings
from app.db import init_db
from app.services import openaq


@pytest.fixture
def sqlite_cache(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'test.db'}")
    init_db()


class FakeResponse:
    def __init__(self, payload: Any = None, error: Exception | None = None) -> None:
        self.payload = payload
        self.error = error

    def json(self) -> Any:
        return self.payload

    def raise_for_status(self) -> None:
        if self.error is not None:
            raise self.error


class FakeClient:
    def __init__(self, responses: list[FakeResponse]) -> None:
        self.responses = iter(responses)
        self.calls = 0
        self.requests: list[tuple[str, dict[str, Any]]] = []

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: object) -> None:
        return None

    async def get(self, url: str, *args: object, **kwargs: object) -> FakeResponse:
        self.calls += 1
        self.requests.append((url, dict(kwargs)))
        return next(self.responses)


@pytest.mark.asyncio
async def test_missing_api_key_returns_no_stations_without_network(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unexpected_client(**kwargs: object) -> None:
        pytest.fail("HTTP client must not be constructed without an API key")

    monkeypatch.setattr(settings, "openaq_api_key", "")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", unexpected_client)

    assert await openaq.fetch_nearby_pm25_stations(12.97, 77.59) == []


@pytest.mark.asyncio
async def test_v3_payload_parsing_and_invalid_values_are_skipped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    measured_at = datetime.now(UTC) - timedelta(hours=2)
    latest = FakeResponse(
        {
            "results": [
                {
                    "sensorsId": 999,
                    "value": 99.0,
                    "datetime": {"utc": (measured_at + timedelta(hours=1)).isoformat()},
                },
                {
                    "sensorsId": 201,
                    "value": -1,
                    "datetime": {"utc": (measured_at + timedelta(hours=1)).isoformat()},
                },
                {
                    "sensorsId": 201,
                    "value": None,
                    "datetime": {"utc": measured_at.isoformat()},
                },
                {
                    "sensorsId": 201,
                    "value": "NaN",
                    "datetime": {"utc": measured_at.isoformat()},
                },
                {
                    "sensorsId": 201,
                    "value": "Infinity",
                    "datetime": {"utc": measured_at.isoformat()},
                },
                {
                    "sensorsId": 201,
                    "value": 18.5,
                    "datetime": {"utc": measured_at.isoformat()},
                },
                {
                    "sensorsId": 201,
                    "value": 12,
                    "datetime": {"utc": "not-a-timestamp"},
                },
            ]
        }
    )
    client = FakeClient(
        [
            FakeResponse(
                {
                    "results": [
                        {
                            "id": 123,
                            "name": "Central Station",
                            "coordinates": {"latitude": 12.97, "longitude": 77.59},
                            "sensors": [
                                {"id": 201, "parameter": {"id": 2, "name": "pm25"}},
                                {"id": 999, "parameter": {"id": 1, "name": "pm10"}},
                            ],
                        },
                        {
                            "id": 124,
                            "name": "No PM2.5 Sensor Station",
                            "coordinates": {"latitude": 12.98, "longitude": 77.60},
                            "sensors": [
                                {"id": 888, "parameter": {"id": 1, "name": "pm10"}},
                            ],
                        },
                    ]
                }
            ),
            latest,
            FakeResponse(
                {
                    "results": [
                        {
                            "sensorsId": 888,
                            "value": 45.0,
                            "datetime": {"utc": measured_at.isoformat()},
                        }
                    ]
                }
            ),
        ]
    )
    monkeypatch.setattr(settings, "openaq_api_key", "test-key")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", lambda **kwargs: client)

    readings = await openaq._fetch_from_api(
        12.97,
        77.59,
        radius_km=25,
        limit=25,
    )

    assert len(readings) == 1
    assert readings[0].station_id == "123"
    assert readings[0].station_name == "Central Station"
    assert readings[0].pm25_ug_m3 == 18.5
    assert readings[0].age_hours == pytest.approx(2, abs=0.01)
    latest_requests = [req for req in client.requests if req[0].endswith("/latest")]
    assert len(latest_requests) == 2
    assert all("params" not in kwargs for _, kwargs in latest_requests)


@pytest.mark.asyncio
async def test_sqlite_cache_hit_skips_second_http_request_and_recomputes_age(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    measured_at = datetime.now(UTC) - timedelta(minutes=5)
    client = FakeClient(
        [
            FakeResponse(
                {
                    "results": [
                        {
                            "id": 23,
                            "name": "Cached Station",
                            "coordinates": {"latitude": 12.97, "longitude": 77.59},
                            "sensors": [
                                {"id": 301, "parameter": {"id": 2, "name": "pm25"}}
                            ],
                        }
                    ]
                }
            ),
            FakeResponse(
                {
                    "results": [
                        {
                            "sensorsId": 301,
                            "value": 9.2,
                            "datetime": {"utc": measured_at.isoformat()},
                        }
                    ]
                }
            ),
        ]
    )
    monkeypatch.setattr(settings, "openaq_api_key", "test-key")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", lambda **kwargs: client)

    first = await openaq.fetch_nearby_pm25_stations(12.971, 77.591)
    second = await openaq.fetch_nearby_pm25_stations(12.971, 77.591)

    assert len(first) == 1
    assert len(second) == 1
    assert second[0].station_id == first[0].station_id
    assert second[0].station_name == first[0].station_name
    assert second[0].pm25_ug_m3 == first[0].pm25_ug_m3
    assert second[0].age_hours >= first[0].age_hours
    assert second[0].age_hours == pytest.approx(first[0].age_hours, abs=0.01)
    assert client.calls == 2


def test_cached_payload_recomputes_age_and_rejects_non_finite() -> None:
    import json

    measured_at = (datetime.now(UTC) - timedelta(hours=3)).isoformat()
    payload = json.dumps(
        [
            {
                "station_id": "1",
                "station_name": "Valid",
                "lat": 12.97,
                "lon": 77.59,
                "pm25_ug_m3": 14.5,
                "measured_at": measured_at,
            },
            {
                "station_id": "2",
                "station_name": "Bad PM",
                "lat": 12.97,
                "lon": 77.59,
                "pm25_ug_m3": "NaN",
                "measured_at": measured_at,
            },
            {
                "station_id": "3",
                "station_name": "Bad Coord",
                "lat": "Infinity",
                "lon": 77.59,
                "pm25_ug_m3": 10.0,
                "measured_at": measured_at,
            },
        ]
    )
    readings = openaq._readings_from_payload(payload)
    assert len(readings) == 1
    assert readings[0].station_id == "1"
    assert readings[0].age_hours == pytest.approx(3.0, abs=0.02)


@pytest.mark.asyncio
async def test_partial_latest_failure_preserves_other_valid_stations(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
) -> None:
    measured_at = datetime.now(UTC) - timedelta(minutes=15)
    client = FakeClient(
        [
            FakeResponse(
                {
                    "results": [
                        {
                            "id": 101,
                            "name": "Rate Limited Station",
                            "coordinates": {"latitude": 12.97, "longitude": 77.58},
                            "sensors": [
                                {"id": 401, "parameter": {"id": 2, "name": "pm25"}}
                            ],
                        },
                        {
                            "id": 102,
                            "name": "Healthy Station",
                            "coordinates": {"latitude": 12.98, "longitude": 77.60},
                            "sensors": [
                                {"id": 402, "parameter": {"id": 2, "name": "pm25"}}
                            ],
                        },
                    ]
                }
            ),
            FakeResponse(
                error=httpx.HTTPStatusError(
                    "429 Too Many Requests",
                    request=httpx.Request("GET", openaq.OPENAQ_LOCATIONS_URL),
                    response=httpx.Response(429),
                )
            ),
            FakeResponse(
                {
                    "results": [
                        {
                            "sensorsId": 402,
                            "value": 24.5,
                            "datetime": {"utc": measured_at.isoformat()},
                        }
                    ]
                }
            ),
        ]
    )
    monkeypatch.setattr(settings, "openaq_api_key", "test-key")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", lambda **kwargs: client)

    readings = await openaq.fetch_nearby_pm25_stations(12.97, 77.59)
    assert len(readings) == 1
    assert readings[0].station_id == "102"
    assert readings[0].pm25_ug_m3 == 24.5


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        httpx.TimeoutException("request timed out"),
        httpx.HTTPStatusError(
            "429 Too Many Requests",
            request=httpx.Request("GET", openaq.OPENAQ_LOCATIONS_URL),
            response=httpx.Response(429),
        ),
        httpx.HTTPStatusError(
            "500 Server Error",
            request=httpx.Request("GET", openaq.OPENAQ_LOCATIONS_URL),
            response=httpx.Response(500),
        ),
    ],
)
async def test_http_failures_return_empty_list(
    monkeypatch: pytest.MonkeyPatch,
    sqlite_cache: None,
    failure: Exception,
) -> None:
    client = FakeClient([FakeResponse(error=failure)])
    monkeypatch.setattr(settings, "openaq_api_key", "test-key")
    monkeypatch.setattr(openaq.httpx, "AsyncClient", lambda **kwargs: client)

    assert await openaq.fetch_nearby_pm25_stations(12.97, 77.59) == []
