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
from app.main import app
from app.services import geocode as geocode_service


def _photon_feature(
    *,
    name: str,
    lon: Any,
    lat: Any,
    city: str = "Bengaluru",
    state: str = "Karnataka",
    country: str = "India",
    suburb: str = "",
) -> dict[str, Any]:
    props: dict[str, Any] = {
        "name": name,
        "city": city,
        "state": state,
        "country": country,
    }
    if suburb:
        props["suburb"] = suburb
    return {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [lon, lat]},
        "properties": props,
    }


def test_geocode_validation_rejects_short_long_limit_and_bad_coords(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    routes.geocode_rate_limiter.clear()

    with TestClient(app) as client:
        assert client.get("/api/v1/geocode", params={"q": " "}).status_code == 422
        assert client.get("/api/v1/geocode", params={"q": " a "}).status_code == 422
        assert client.get("/api/v1/geocode", params={"q": "x" * 121}).status_code == 422
        assert (
            client.get("/api/v1/geocode", params={"q": "Cubbon", "limit": 6}).status_code
            == 422
        )
        assert (
            client.get("/api/v1/geocode", params={"q": "Cubbon", "lat": "nan"}).status_code
            == 422
        )
        assert (
            client.get("/api/v1/geocode", params={"q": "Cubbon", "lon": 190.0}).status_code
            == 422
        )


def test_geocode_parses_photon_payload_caches_and_prunes_expired(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "geocode_cache.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(settings, "geocode_cache_minutes", 24 * 60)
    monkeypatch.setattr(main, "init_db", db.init_db)
    db.init_db()
    routes.geocode_rate_limiter.clear()

    # Seed an expired cache row (> 24h old) to confirm pruning removes it on save
    stale_time = (datetime.now(UTC) - timedelta(hours=30)).isoformat()
    with db.db_session() as conn:
        conn.execute(
            "INSERT INTO geocode_cache (cache_key, payload_json, fetched_at) VALUES (?, ?, ?)",
            ("geocode:old_entry:global:5", "[]", stale_time),
        )

    upstream_calls: list[dict[str, Any]] = []

    class FakeAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            self.headers = kwargs.get("headers", {})

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, *, params: dict[str, Any]) -> httpx.Response:
            upstream_calls.append({"url": url, "params": params, "headers": self.headers})
            payload = {
                "type": "FeatureCollection",
                "features": [
                    # Invalid lon should be silently filtered out
                    _photon_feature(name="Invalid Spot", lon=250.0, lat=12.9),
                    _photon_feature(
                        name="Cubbon Park",
                        lon=77.5929,
                        lat=12.9763,
                        suburb="Sampangi Rama Nagar",
                    ),
                    _photon_feature(
                        name="Lalbagh Botanical Garden",
                        lon=77.5848,
                        lat=12.9507,
                    ),
                ],
            }
            return httpx.Response(200, json=payload, request=httpx.Request("GET", url))

    monkeypatch.setattr(geocode_service.httpx, "AsyncClient", FakeAsyncClient)

    with TestClient(app) as client:
        first = client.get(
            "/api/v1/geocode",
            params={"q": "  Cubbon   Park ", "lat": 12.9716, "lon": 77.5946, "limit": 5},
        )
        assert first.status_code == 200
        body = first.json()
        assert body["query"] == "Cubbon Park"
        assert body["cache_hit"] is False
        assert body["count"] == 2
        assert body["results"][0] == {
            "label": "Cubbon Park",
            "subtitle": "Sampangi Rama Nagar, Bengaluru, Karnataka, India",
            "lat": 12.9763,
            "lon": 77.5929,
        }
        assert len(upstream_calls) == 1
        assert upstream_calls[0]["headers"]["User-Agent"] == settings.osrm_user_agent
        assert upstream_calls[0]["params"]["q"] == "Cubbon Park"

        # Second call hits SQLite WAL geocode_cache even with minor pan within 1-decimal cell
        second = client.get(
            "/api/v1/geocode",
            params={"q": "cubbon park", "lat": 12.98, "lon": 77.60, "limit": 5},
        )
        assert second.status_code == 200
        second_body = second.json()
        assert second_body["cache_hit"] is True
        assert second_body["results"] == body["results"]
        assert len(upstream_calls) == 1

    with db.db_session() as conn:
        stale_row = conn.execute(
            "SELECT 1 FROM geocode_cache WHERE cache_key = ?",
            ("geocode:old_entry:global:5",),
        ).fetchone()
        assert stale_row is None
        fresh_row = conn.execute(
            "SELECT payload_json FROM geocode_cache WHERE cache_key = ?",
            ("geocode:cubbon park:13.0,77.6:5",),
        ).fetchone()
        assert fresh_row is not None
        assert len(json.loads(fresh_row["payload_json"])) == 2


def test_geocode_handles_upstream_timeout_and_rate_limit(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "geocode_timeout.db"
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{db_path.as_posix()}")
    monkeypatch.setattr(main, "init_db", db.init_db)
    db.init_db()
    routes.geocode_rate_limiter.clear()

    class TimeoutAsyncClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def get(self, url: str, *, params: dict[str, Any]) -> httpx.Response:
            raise httpx.ReadTimeout("simulated photon timeout")

    monkeypatch.setattr(geocode_service.httpx, "AsyncClient", TimeoutAsyncClient)

    with TestClient(app) as client:
        resp = client.get("/api/v1/geocode", params={"q": "Connaught Place"})
        assert resp.status_code == 504
        assert resp.headers.get("cache-control") == "no-store"
        detail = resp.json()["detail"]
        assert "timed out" in detail.lower()
        assert "traceback" not in detail.lower()

        # Verify per-IP rate limiter kicks in cleanly at configured threshold
        monkeypatch.setattr(settings, "geocode_rate_limit_requests", 1)
        routes.geocode_rate_limiter.clear()
        first_allowed = client.get("/api/v1/geocode", params={"q": "India Gate"})
        assert first_allowed.status_code == 504
        rate_limited = client.get("/api/v1/geocode", params={"q": "India Gate"})
        assert rate_limited.status_code == 429
        assert "Retry-After" in rate_limited.headers
