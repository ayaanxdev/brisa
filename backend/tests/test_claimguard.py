from __future__ import annotations

import json
from typing import Any, Self

import httpx
import pytest
from fastapi.testclient import TestClient

from app import main
from app.config import settings
from app.core import claimguard
from app.core.claimguard import (
    FactGraph,
    LanguageCode,
    generate_advisory,
    verify_advisory_slots,
)
from app.main import app


def _sample_fact_graph(*, regional: bool = False) -> FactGraph:
    return FactGraph(
        pm25_ug_m3=142.34,
        india_naqi=318,
        india_category="Very Poor",
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=2.84,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=0 if regional else 4,
        is_regional_estimate=regional,
    )


class FakeJsonResponse:
    def __init__(
        self,
        payload: dict[str, Any],
        error: Exception | None = None,
    ) -> None:
        self._payload = payload
        self._error = error

    def raise_for_status(self) -> None:
        if self._error is not None:
            raise self._error

    def json(self) -> dict[str, Any]:
        return self._payload


class FakeAsyncClient:
    def __init__(self, response: FakeJsonResponse) -> None:
        self._response = response
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *args: object) -> None:
        return None

    async def post(self, url: str, **kwargs: Any) -> FakeJsonResponse:
        self.calls.append((url, kwargs))
        return self._response


@pytest.mark.asyncio
@pytest.mark.parametrize("language", ["en", "hi", "hinglish", "kn"])
async def test_deterministic_fallback_all_languages_with_no_keys(
    monkeypatch: pytest.MonkeyPatch,
    language: LanguageCode,
) -> None:
    def fail_if_network(**kwargs: object) -> None:
        pytest.fail("HTTP client must not run when API keys are empty")

    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", fail_if_network)

    fg = _sample_fact_graph(regional=False)
    res = await generate_advisory(fg, language)

    assert res.language == language
    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "no_api_key"
    assert res.headline
    assert res.advisory
    assert len(res.actions) >= 3
    assert res.verified_slots["pm25_ug_m3"] == 142.34
    assert res.verified_slots["india_naqi"] == 318
    assert res.verified_slots["is_regional_estimate"] is False

    is_valid, unverified = verify_advisory_slots(
        res.headline, res.advisory, res.actions, fg
    )
    assert is_valid, f"Deterministic output had unverified numbers: {unverified}"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("language", "expected_snippet"),
    [
        ("en", "regional model estimate"),
        ("hi", "क्षेत्रीय मॉडल अनुमान"),
        ("hinglish", "regional model estimate"),
        ("kn", "ಪ್ರಾದೇಶಿಕ ಮಾದರಿಯ ಅಂದಾಜು"),
    ],
)
async def test_deterministic_honestly_flags_regional_estimate(
    monkeypatch: pytest.MonkeyPatch,
    language: LanguageCode,
    expected_snippet: str,
) -> None:
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    fg = _sample_fact_graph(regional=True)
    res = await generate_advisory(fg, language)

    assert res.verified_slots["is_regional_estimate"] is True
    assert expected_snippet in res.advisory


@pytest.mark.asyncio
async def test_slot_verifier_accepts_grounded_gemini_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    grounded_json = json.dumps(
        {
            "headline": "Very Poor air quality (NAQI 318) — wear an N95 mask",
            "advisory": (
                "PM2.5 is 142.3 µg/m³ across 4 active ground stations, with India NAQI 318, "
                "US EPA AQI 209, wind speed 2.8 m/s, and 2 upwind hotspots."
            ),
            "actions": [
                "Wear a well-fitted N95 mask for outdoor commutes.",
                "Avoid outdoor exercise until PM2.5 drops.",
                "Keep windows closed because 2 upwind hotspots are active.",
            ],
        }
    )
    client = FakeAsyncClient(
        FakeJsonResponse(
            {
                "candidates": [
                    {"content": {"parts": [{"text": grounded_json}]}},
                ]
            }
        )
    )
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    fg = _sample_fact_graph(regional=False)
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "llm_verified"
    assert res.fallback_reason is None
    assert "142.3" in res.advisory
    assert len(client.calls) == 1
    assert "generativelanguage.googleapis.com" in client.calls[0][0]


@pytest.mark.asyncio
async def test_slot_verifier_accepts_grounded_nvidia_nim_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    grounded_json = json.dumps(
        {
            "headline": "Air quality poor hai (NAQI 318)",
            "advisory": (
                "4 ground stations ke hisaab se PM2.5 142 µg/m³ aur US EPA AQI 209 hai, "
                "wind 2.8 m/s par chal rahi hai."
            ),
            "actions": [
                "Bahar jaate waqt N95 mask pehnein.",
                "Heavy outdoor workout avoid karein.",
                "Upwind mein 2 hotspots hain, khidkiyan band rakhein.",
            ],
        }
    )
    client = FakeAsyncClient(
        FakeJsonResponse(
            {
                "choices": [
                    {"message": {"content": f"```json\n{grounded_json}\n```"}},
                ]
            }
        )
    )
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "nv-key")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    fg = _sample_fact_graph(regional=False)
    res = await generate_advisory(fg, "hinglish")

    assert res.generation_mode == "llm_verified"
    assert res.fallback_reason is None
    assert len(client.calls) == 1
    assert client.calls[0][0] == claimguard.NVIDIA_NIM_ENDPOINT
    assert client.calls[0][1]["json"]["model"] == "nvidia/nemotron-3.5-lightning-30b-a3b"


@pytest.mark.asyncio
async def test_slot_verifier_rejects_hallucinated_number_and_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    hallucinated_json = json.dumps(
        {
            "headline": "High pollution (NAQI 318)",
            "advisory": "PM2.5 is 142.3 µg/m³ across 4 stations; avoid outdoors for 45 minutes.",
            "actions": [
                "Wear an N95 mask outdoors.",
                "Keep indoor PM2.5 below 15 µg/m³.",
                "Check updates later.",
            ],
        }
    )
    client = FakeAsyncClient(
        FakeJsonResponse(
            {
                "candidates": [
                    {"content": {"parts": [{"text": hallucinated_json}]}},
                ]
            }
        )
    )
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    fg = _sample_fact_graph(regional=False)
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "slot_verification_failed"
    assert "45" not in res.advisory
    assert "15" not in "\n".join(res.actions)


@pytest.mark.asyncio
async def test_provider_http_error_falls_back_gracefully(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    req = httpx.Request("POST", claimguard.GEMINI_ENDPOINT)
    client = FakeAsyncClient(
        FakeJsonResponse({}, error=httpx.ConnectTimeout("timed out", request=req))
    )
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    fg = _sample_fact_graph(regional=True)
    res = await generate_advisory(fg, "kn")

    assert res.language == "kn"
    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "provider_error"


def test_advisory_route_accepts_flat_and_nested_payloads_and_validates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    with TestClient(app) as client:
        flat_res = client.post(
            "/api/v1/air/advisory",
            json={
                "language": "hi",
                "pm25_ug_m3": 42.5,
                "india_naqi": 71,
                "india_category": "Satisfactory",
                "us_epa_aqi": 118,
                "us_category": "Unhealthy for Sensitive Groups",
                "wind_speed_ms": 3.2,
                "wind_direction_deg": 240.0,
                "upwind_hotspot_count": 1,
                "active_station_count": 3,
                "is_regional_estimate": False,
            },
        )
        assert flat_res.status_code == 200
        flat_body = flat_res.json()
        assert flat_body["language"] == "hi"
        assert flat_body["generation_mode"] == "deterministic_fallback"
        assert flat_body["fallback_reason"] == "no_api_key"
        assert flat_body["verified_slots"]["active_station_count"] == 3

        nested_res = client.post(
            "/api/v1/air/advisory",
            json={
                "language": "en",
                "source_type": "regional_estimate",
                "pm25_ug_m3": 85.0,
                "wind": {"speed_ms": 2.1, "from_deg": 180.0},
                "aqi": {
                    "india_naqi": 183,
                    "india_category": "Moderate",
                    "us_epa_aqi": 166,
                    "us_epa_category": "Unhealthy",
                },
                "provenance": {"used_stations": []},
                "thermal_hotspots": {"upwind_count": 2},
            },
        )
        assert nested_res.status_code == 200
        nested_body = nested_res.json()
        assert nested_body["verified_slots"]["is_regional_estimate"] is True
        assert nested_body["verified_slots"]["upwind_hotspot_count"] == 2
        assert "regional model estimate" in nested_body["advisory"]

        bad_lang = client.post(
            "/api/v1/air/advisory",
            json={"language": "fr", "pm25_ug_m3": 20.0},
        )
        assert bad_lang.status_code == 422

        bad_pm = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "pm25_ug_m3": -5.0},
        )
        assert bad_pm.status_code == 422

        bad_nested_naqi = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "reading": {"aqi": {"india_naqi": 900}}},
        )
        assert bad_nested_naqi.status_code == 422

        bad_nested_wind = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "wind": {"from_deg": 900}},
        )
        assert bad_nested_wind.status_code == 422

        zero_override = client.post(
            "/api/v1/air/advisory",
            json={
                "language": "en",
                "india_naqi": 0,
                "wind_direction_deg": 0.0,
                "active_station_count": 0,
                "upwind_hotspot_count": 0,
                "aqi": {"india_naqi": 150},
                "wind": {"from_deg": 180.0},
                "provenance": {"used_stations": [{"station_id": "s1"}]},
                "thermal_hotspots": {"upwind_count": 3},
            },
        )
        assert zero_override.status_code == 200
        zero_slots = zero_override.json()["verified_slots"]
        assert zero_slots["india_naqi"] == 0
        assert zero_slots["wind_direction_deg"] == 0.0
        assert zero_slots["active_station_count"] == 0
        assert zero_slots["upwind_hotspot_count"] == 0

        unavailable_res = client.post(
            "/api/v1/air/advisory",
            json={"language": "en"},
        )
        assert unavailable_res.status_code == 200
        unavailable_body = unavailable_res.json()
        assert "fused from 0" not in unavailable_body["advisory"].lower()
        assert "no active ground-station readings are available" in unavailable_body["advisory"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("headline", "advisory_text"),
    [
        (
            "Air quality alert",
            "PM2.5 is 209 µg/m³ across 4 active ground stations.",
        ),
        (
            "India NAQI 2",
            "PM2.5 is 142.3 µg/m³ across 4 active ground stations.",
        ),
    ],
)
async def test_slot_verifier_rejects_cross_field_number_swap(
    monkeypatch: pytest.MonkeyPatch,
    headline: str,
    advisory_text: str,
) -> None:
    swapped_json = json.dumps(
        {
            "headline": headline,
            "advisory": advisory_text,
            "actions": [
                "Wear an N95 mask outdoors.",
                "Limit outdoor exercise.",
                "Keep windows closed.",
            ],
        }
    )
    client = FakeAsyncClient(
        FakeJsonResponse(
            {
                "candidates": [
                    {"content": {"parts": [{"text": swapped_json}]}},
                ]
            }
        )
    )
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    fg = _sample_fact_graph(regional=False)
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "slot_verification_failed"


@pytest.mark.asyncio
async def test_regional_attribution_contradiction_rejected_even_without_numbers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    contradictory_json = json.dumps(
        {
            "headline": "Poor air quality outdoors",
            "advisory": "This reading is fused from nearby ground stations and advises caution.",
            "actions": [
                "Wear an N95 mask during commutes.",
                "Avoid strenuous outdoor activity.",
                "Keep indoor windows closed.",
            ],
        }
    )
    client = FakeAsyncClient(
        FakeJsonResponse(
            {
                "candidates": [
                    {"content": {"parts": [{"text": contradictory_json}]}},
                ]
            }
        )
    )
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    fg = _sample_fact_graph(regional=True)
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "slot_verification_failed"
    assert "regional model estimate" in res.advisory

