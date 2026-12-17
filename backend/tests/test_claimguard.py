from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Self

import httpx
import pytest
from fastapi.testclient import TestClient

from app import main
from app.api import routes
from app.config import settings
from app.core import claimguard
from app.core.claimguard import (
    FactGraph,
    LanguageCode,
    generate_advisory,
    verify_advisory_slots,
)
from app.evals.claimguard_eval import run_claimguard_eval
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

        bad_nested_naqi_type = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "aqi": {"india_naqi": "bad"}},
        )
        assert bad_nested_naqi_type.status_code == 422

        bad_nested_wind_bool = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "wind": {"speed_ms": True}},
        )
        assert bad_nested_wind_bool.status_code == 422

        bad_flat_wind_bool = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "wind_speed_ms": True},
        )
        assert bad_flat_wind_bool.status_code == 422

        bad_flat_naqi_bool = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "india_naqi": False},
        )
        assert bad_flat_naqi_bool.status_code == 422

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


def test_disallowed_pollutant_figure_rejected_even_if_value_matches_pm25() -> None:
    fg = _sample_fact_graph(regional=False)
    is_valid, unverified = verify_advisory_slots(
        "High pollution alert (NAQI 318)",
        "PM2.5 is 142.3 µg/m³ and PM10 is 142.3 µg/m³ across 4 active ground stations.",
        ["Wear an N95 mask outdoors."],
        fg,
    )
    assert is_valid is False
    assert 142.3 in unverified


@pytest.mark.asyncio
async def test_incompatible_unit_mg_m3_rejected_and_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fg = _sample_fact_graph(regional=False)

    # Compatible units remain valid
    for unit_label in ("µg/m³", "ug/m3"):
        ok, bad_nums = verify_advisory_slots(
            "High pollution alert (NAQI 318)",
            f"PM2.5 is 142.3 {unit_label} across 4 active ground stations.",
            ["Wear an N95 mask outdoors."],
            fg,
        )
        assert ok is True, f"Expected {unit_label} to pass, got unverified={bad_nums}"

    # Incompatible mg/m³ unit must be rejected and trigger deterministic fallback
    bad_unit_json = json.dumps(
        {
            "headline": "High pollution alert (NAQI 318)",
            "advisory": "PM2.5 is 142.3 mg/m³ across 4 active ground stations.",
            "actions": [
                "Avoid outdoor exposure.",
                "Wear a sealed N95 mask.",
                "Keep windows closed.",
            ],
        }
    )
    client = FakeAsyncClient(
        FakeJsonResponse(
            {
                "candidates": [
                    {"content": {"parts": [{"text": bad_unit_json}]}},
                ]
            }
        )
    )
    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: client)

    res = await generate_advisory(fg, "en")
    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "slot_verification_failed"
    assert "mg/m³" not in res.advisory
    assert "µg/m³" in res.advisory


@pytest.mark.asyncio
async def test_us_epa_aqi_only_derives_severity_instead_of_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    fg = FactGraph(
        pm25_ug_m3=None,
        india_naqi=None,
        india_category=None,
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=None,
        wind_direction_deg=None,
        upwind_hotspot_count=0,
        active_station_count=4,
        is_regional_estimate=False,
    )
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "deterministic_fallback"
    assert "currently limited" not in res.headline.lower()
    assert "high pollution alert" in res.headline.lower()
    assert "EPA AQI 209" in res.headline
    assert "ground sensor telemetry is currently unavailable" not in "\n".join(res.actions).lower()
    assert "fused from 4 active ground stations" in res.advisory.lower()
    is_valid, unverified = verify_advisory_slots(res.headline, res.advisory, res.actions, fg)
    assert is_valid, f"EPA-only advisory had unverified numbers: {unverified}"


@pytest.mark.asyncio
async def test_claimguard_eval_suite_offline_passes_all_cases(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    out_file = tmp_path / "latest_eval_summary.json"
    replace_calls: list[tuple[Path, Path]] = []
    real_replace = os.replace

    def spy_replace(src: str | Path, dst: str | Path) -> None:
        replace_calls.append((Path(src), Path(dst)))
        real_replace(src, dst)

    import app.evals.claimguard_eval as eval_mod

    monkeypatch.setattr(eval_mod.os, "replace", spy_replace)
    summary = await run_claimguard_eval(include_live=False, output_path=out_file)

    assert summary["total_cases"] >= 20
    assert summary["passed_cases"] == summary["total_cases"]
    assert summary["slot_verifier_pass_rate"] == 1.0
    assert summary["adversarial_catch_rate"] == 1.0
    assert set(summary["languages"]) == {"en", "hi", "hinglish", "kn"}
    assert summary["latency_ms"]["p50"] >= 0.0
    assert summary["latency_ms"]["mean"] >= 0.0
    assert out_file.is_file()
    assert len(replace_calls) == 1
    src_path, dst_path = replace_calls[0]
    assert src_path.parent == out_file.parent
    assert src_path != out_file
    assert dst_path == out_file
    assert [p.name for p in tmp_path.iterdir()] == ["latest_eval_summary.json"]
    persisted = json.loads(out_file.read_text(encoding="utf-8"))
    assert persisted["total_cases"] == summary["total_cases"]


def test_claimguard_eval_summary_route(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    missing_path = tmp_path / "missing_eval_summary.json"
    monkeypatch.setattr(routes, "SUMMARY_OUTPUT_PATH", missing_path)

    with TestClient(app) as client:
        missing_res = client.get("/api/v1/evals/claimguard")
        assert missing_res.status_code == 404

        sample_summary = {
            "suite": "claimguard_multilingual_eval",
            "total_cases": 25,
            "slot_verifier_pass_rate": 1.0,
            "adversarial_catch_rate": 1.0,
        }
        missing_path.write_text(json.dumps(sample_summary), encoding="utf-8")
        ok_res = client.get("/api/v1/evals/claimguard")
        assert ok_res.status_code == 200
        assert ok_res.json()["total_cases"] == 25


def test_leading_decimal_and_unrecognized_units_and_suffix_pollutant_rejected() -> None:
    fg = FactGraph(
        pm25_ug_m3=142.34,
        india_naqi=318,
        india_category="Very Poor",
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=5.0,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=4,
        is_regional_estimate=False,
    )

    # Leading decimal ".5 m/s" must parse as 0.5 (not 5.0) and fail against wind_speed_ms=5.0
    ok_leading, bad_leading = verify_advisory_slots(
        "High pollution alert (NAQI 318)",
        "PM2.5 is 142.3 µg/m³ with wind speed .5 m/s across 4 active ground stations.",
        ["Wear an N95 mask.", "Stay indoors.", "Keep windows closed."],
        fg,
    )
    assert ok_leading is False
    assert 0.5 in bad_leading

    # Unrecognized phrase "metres per minute" on a dimensioned field must be rejected
    ok_unrec, bad_unrec = verify_advisory_slots(
        "High pollution alert (NAQI 318)",
        "PM2.5 is 142.3 µg/m³ with wind speed 5.0 metres per minute.",
        ["Wear an N95 mask.", "Stay indoors.", "Keep windows closed."],
        fg,
    )
    assert ok_unrec is False
    assert 5.0 in bad_unrec

    # Unsupported pollutant appearing after a concentration measurement must be rejected
    ok_suffix_pm10, bad_suffix_pm10 = verify_advisory_slots(
        "High pollution alert (NAQI 318)",
        "Concentration is 142.3 µg/m³ of PM10 across 4 active ground stations.",
        ["Wear an N95 mask.", "Stay indoors.", "Keep windows closed."],
        fg,
    )
    assert ok_suffix_pm10 is False
    assert 142.3 in bad_suffix_pm10


@pytest.mark.asyncio
async def test_us_epa_aqi_takes_precedence_over_low_pm25(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    fg = FactGraph(
        pm25_ug_m3=8.0,
        india_naqi=None,
        india_category=None,
        us_epa_aqi=180,
        us_category="Unhealthy",
        wind_speed_ms=2.5,
        wind_direction_deg=180.0,
        upwind_hotspot_count=0,
        active_station_count=3,
        is_regional_estimate=False,
    )
    res = await generate_advisory(fg, "en")

    assert "poor air quality" in res.headline.lower()
    assert "EPA AQI 180" in res.headline
    assert "safe for most people" not in "\n".join(res.actions).lower()


@pytest.mark.asyncio
async def test_contradictory_excellent_guidance_rejected_on_severe_delhi_aqi(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    contradictory_json = json.dumps(
        {
            "headline": "Excellent air quality in Delhi today (NAQI 457)",
            "advisory": "PM2.5 is 392.4 µg/m³ across 6 active ground stations with 2 upwind hotspots.",
            "actions": [
                "Enjoy outdoor exercise because air quality is excellent.",
                "Open windows for fresh air.",
                "No mask needed outdoors.",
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

    delhi_fg = FactGraph(
        pm25_ug_m3=392.4,
        india_naqi=457,
        india_category="Severe",
        us_epa_aqi=500,
        us_category="Hazardous",
        wind_speed_ms=1.8,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=6,
        is_regional_estimate=False,
    )
    res = await generate_advisory(delhi_fg, "en")

    assert res.generation_mode == "deterministic_fallback"
    assert res.fallback_reason == "slot_verification_failed"
    assert "excellent" not in res.headline.lower()
    assert "excellent" not in "\n".join(res.actions).lower()


@pytest.mark.asyncio
async def test_gemini_failure_falls_back_to_nvidia_before_deterministic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    nvidia_json = json.dumps(
        {
            "headline": "High pollution alert (NAQI 318)",
            "advisory": (
                "This is a regional model estimate (active ground stations: 0) "
                "with PM2.5 142.3 µg/m³, US EPA AQI 209, wind speed 2.8 m/s, "
                "and 2 upwind hotspots."
            ),
            "actions": [
                "Avoid unnecessary outdoor exposure.",
                "Wear a sealed N95 mask outdoors.",
                "Keep windows closed.",
            ],
        }
    )
    calls: list[str] = []

    class DualProviderClient:
        async def __aenter__(self) -> Self:
            return self

        async def __aexit__(self, *args: object) -> None:
            return None

        async def post(self, url: str, **kwargs: Any) -> FakeJsonResponse:
            calls.append(url)
            if "generativelanguage.googleapis.com" in url:
                req = httpx.Request("POST", url)
                return FakeJsonResponse({}, error=httpx.ConnectTimeout("timeout", request=req))
            return FakeJsonResponse(
                {"choices": [{"message": {"content": nvidia_json}}]}
            )

    monkeypatch.setattr(settings, "gemini_api_key", "gem-key")
    monkeypatch.setattr(settings, "nvidia_api_key", "nv-key")
    monkeypatch.setattr(claimguard.httpx, "AsyncClient", lambda **kwargs: DualProviderClient())

    fg = _sample_fact_graph(regional=True)
    res = await generate_advisory(fg, "en")

    assert res.generation_mode == "llm_verified"
    assert res.fallback_reason is None
    assert len(calls) == 2
    assert "generativelanguage.googleapis.com" in calls[0]
    assert calls[1] == claimguard.NVIDIA_NIM_ENDPOINT
    assert "This is a regional model estimate (active ground stations: 0)" in res.advisory


def test_settings_rejects_non_positive_or_non_finite_claimguard_timeout() -> None:
    from pydantic import ValidationError

    from app.config import Settings

    assert Settings(claimguard_timeout_seconds=8.0).claimguard_timeout_seconds == 8.0
    for bad in (0.0, -1.5, float("nan"), float("inf")):
        with pytest.raises(ValidationError):
            Settings(claimguard_timeout_seconds=bad)


def test_adjacent_one_decimal_pm25_rejected() -> None:
    fg = FactGraph(
        pm25_ug_m3=8.5,
        india_naqi=14,
        india_category="Good",
        us_epa_aqi=48,
        us_category="Good",
        wind_speed_ms=6.2,
        wind_direction_deg=235.0,
        upwind_hotspot_count=0,
        active_station_count=4,
        is_regional_estimate=False,
    )
    ok_exact, _ = verify_advisory_slots(
        "Air quality is Good (NAQI 14)",
        "PM2.5 is 8.5 µg/m³ across 4 active ground stations.",
        ["Outdoor exercise is safe."],
        fg,
    )
    assert ok_exact is True

    ok_adjacent, bad_adjacent = verify_advisory_slots(
        "Air quality is Good (NAQI 14)",
        "PM2.5 is 8.6 µg/m³ across 4 active ground stations.",
        ["Outdoor exercise is safe."],
        fg,
    )
    assert ok_adjacent is False
    assert 8.6 in bad_adjacent


def test_air_current_payload_passes_advisory_route_and_rejects_oversized_fields(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(main, "init_db", lambda: None)
    monkeypatch.setattr(settings, "gemini_api_key", "")
    monkeypatch.setattr(settings, "nvidia_api_key", "")

    current_like_payload = {
        "coordinates": {"lat": 12.9716, "lon": 77.5946},
        "source_type": "live_fused",
        "cache_hit": False,
        "pm25_ug_m3": 142.3,
        "pm25_uncertainty_ug_m3": 9.4,
        "wind": {"speed_ms": 2.8, "from_deg": 295.0, "temperature_c": 24.5},
        "aqi": {
            "india_naqi": 318.0,
            "india_category": "Very Poor",
            "india_prominent_pollutant": "PM2.5",
            "india_official_compliant": True,
            "estimated_grap_stage": "Stage II",
            "us_epa_aqi": 209,
            "us_epa_category": "Very Unhealthy",
        },
        "provenance": {
            "used_stations": [
                {"station_id": "s1", "station_name": "BTM", "pm25_ug_m3": 140.0},
                {"station_id": "s2", "station_name": "Hebbal", "pm25_ug_m3": 145.0},
            ],
            "excluded_stations": [],
            "spike_rejections": [],
        },
        "thermal_hotspots": {"count_50km": 3, "upwind_count": 2, "nearest_km": 11.2, "max_frp_mw": 28.0},
    }

    with TestClient(app) as client:
        ok_res = client.post("/api/v1/air/advisory", json=current_like_payload)
        assert ok_res.status_code == 200
        slots = ok_res.json()["verified_slots"]
        assert slots["india_naqi"] == 318
        assert slots["us_epa_aqi"] == 209
        assert slots["active_station_count"] == 2
        assert slots["upwind_hotspot_count"] == 2

        bad_cat = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "india_category": "X" * 65},
        )
        assert bad_cat.status_code == 422

        bad_src = client.post(
            "/api/v1/air/advisory",
            json={"language": "en", "source_type": "S" * 65},
        )
        assert bad_src.status_code == 422

