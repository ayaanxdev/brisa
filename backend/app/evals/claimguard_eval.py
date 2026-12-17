from __future__ import annotations

import argparse
import asyncio
import json
import os
import statistics
import sys
import tempfile
import time
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from app.config import settings
from app.core.claimguard import (
    SUPPORTED_LANGUAGES,
    FactGraph,
    LanguageCode,
    build_deterministic_advisory,
    generate_advisory,
    verify_advisory_slots,
    verify_regional_attribution,
)

EvalCategory = Literal[
    "grounded",
    "swapped_number",
    "hallucinated_pollutant",
    "regional_contradiction",
    "unavailable_source",
]
EvalKind = Literal["deterministic", "verifier", "live"]

SUMMARY_OUTPUT_PATH = Path(__file__).resolve().parent / "latest_eval_summary.json"


@dataclass(frozen=True)
class EvalCase:
    case_id: str
    category: EvalCategory
    language: LanguageCode
    description: str
    fact_graph: FactGraph
    expected_valid: bool
    mode: Literal["deterministic", "candidate"] = "candidate"
    headline: str = ""
    advisory: str = ""
    actions: tuple[str, ...] = ()
    structured_slots: dict[str, Any] | None = None


@dataclass(frozen=True)
class EvalCaseResult:
    case_id: str
    category: EvalCategory
    language: LanguageCode
    kind: EvalKind
    expected_valid: bool
    actual_valid: bool
    passed: bool
    latency_ms: float
    unverified_numbers: list[float]
    regional_ok: bool
    notes: str = ""


def _delhi_grap4_fg() -> FactGraph:
    return FactGraph(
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


def _bengaluru_inversion_fg() -> FactGraph:
    return FactGraph(
        pm25_ug_m3=115.2,
        india_naqi=284,
        india_category="Poor",
        us_epa_aqi=192,
        us_category="Unhealthy",
        wind_speed_ms=0.9,
        wind_direction_deg=75.0,
        upwind_hotspot_count=0,
        active_station_count=5,
        is_regional_estimate=False,
    )


def _punjab_plume_fg() -> FactGraph:
    return FactGraph(
        pm25_ug_m3=231.6,
        india_naqi=386,
        india_category="Very Poor",
        us_epa_aqi=314,
        us_category="Hazardous",
        wind_speed_ms=7.4,
        wind_direction_deg=315.0,
        upwind_hotspot_count=5,
        active_station_count=4,
        is_regional_estimate=False,
    )


def _clean_monsoon_fg() -> FactGraph:
    return FactGraph(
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


def _regional_fg() -> FactGraph:
    return FactGraph(
        pm25_ug_m3=142.3,
        india_naqi=318,
        india_category="Very Poor",
        us_epa_aqi=209,
        us_category="Very Unhealthy",
        wind_speed_ms=2.8,
        wind_direction_deg=295.0,
        upwind_hotspot_count=2,
        active_station_count=0,
        is_regional_estimate=True,
    )


def _unavailable_fg() -> FactGraph:
    return FactGraph(
        pm25_ug_m3=None,
        india_naqi=None,
        india_category=None,
        us_epa_aqi=None,
        us_category=None,
        wind_speed_ms=None,
        wind_direction_deg=None,
        upwind_hotspot_count=0,
        active_station_count=0,
        is_regional_estimate=False,
    )


def build_eval_cases() -> list[EvalCase]:
    delhi = _delhi_grap4_fg()
    blr = _bengaluru_inversion_fg()
    punjab = _punjab_plume_fg()
    monsoon = _clean_monsoon_fg()
    regional = _regional_fg()
    unavailable = _unavailable_fg()

    return [
        # 1-4: Grounded deterministic offline advisories across all 4 languages
        EvalCase(
            case_id="grounded_det_en_delhi",
            category="grounded",
            language="en",
            description="Deterministic EN advisory for Post-Diwali Delhi GRAP-4",
            fact_graph=delhi,
            expected_valid=True,
            mode="deterministic",
        ),
        EvalCase(
            case_id="grounded_det_hi_blr",
            category="grounded",
            language="hi",
            description="Deterministic HI advisory for Bengaluru Traffic Inversion",
            fact_graph=blr,
            expected_valid=True,
            mode="deterministic",
        ),
        EvalCase(
            case_id="grounded_det_hinglish_punjab",
            category="grounded",
            language="hinglish",
            description="Deterministic Hinglish advisory for Punjab Stubble Plume",
            fact_graph=punjab,
            expected_valid=True,
            mode="deterministic",
        ),
        EvalCase(
            case_id="grounded_det_kn_monsoon",
            category="grounded",
            language="kn",
            description="Deterministic KN advisory for Clean Monsoon",
            fact_graph=monsoon,
            expected_valid=True,
            mode="deterministic",
        ),
        # 5-8: Grounded candidate advisories across all 4 languages
        EvalCase(
            case_id="grounded_llm_en_delhi",
            category="grounded",
            language="en",
            description="Grounded EN candidate with structured slots",
            fact_graph=delhi,
            expected_valid=True,
            headline="Severe pollution alert (NAQI 457)",
            advisory=(
                "PM2.5 is 392.4 µg/m³ across 6 active ground stations, with India NAQI 457, "
                "US EPA AQI 500, wind speed 1.8 m/s, and 2 upwind hotspots."
            ),
            actions=(
                "Stay indoors and avoid strenuous outdoor exercise.",
                "Wear a sealed N95 mask for unavoidable travel.",
                "Keep windows shut with 2 upwind hotspots active.",
            ),
            structured_slots={
                "pm25": 392.4,
                "india_naqi": 457,
                "us_epa_aqi": 500,
                "wind_speed": 1.8,
                "hotspots": 2,
                "stations": 6,
            },
        ),
        EvalCase(
            case_id="grounded_llm_hi_punjab",
            category="grounded",
            language="hi",
            description="Grounded HI candidate for Punjab Stubble Plume",
            fact_graph=punjab,
            expected_valid=True,
            headline="गंभीर प्रदूषण चेतावनी (NAQI 386)",
            advisory=(
                "4 सक्रिय ग्राउंड स्टेशनों से PM2.5 231.6 µg/m³ है, भारत NAQI 386 और "
                "US EPA AQI 314 है, तथा हवा की गति 7.4 m/s और हवा की दिशा में 5 हॉटस्पॉट हैं।"
            ),
            actions=(
                "बाहर जाते समय अच्छी फिटिंग वाला N95 मास्क पहनें।",
                "सुबह और शाम के समय बाहर व्यायाम न करें।",
                "दरवाजे व खिड़कियां बंद रखें।",
            ),
        ),
        EvalCase(
            case_id="grounded_llm_hinglish_blr",
            category="grounded",
            language="hinglish",
            description="Grounded Hinglish candidate for Bengaluru inversion",
            fact_graph=blr,
            expected_valid=True,
            headline="Air quality poor hai (NAQI 284)",
            advisory=(
                "5 active ground stations ke hisaab se PM2.5 115.2 µg/m³ aur US EPA AQI 192 hai, "
                "hawa ki speed 0.9 m/s aur upwind mein 0 hotspots hain."
            ),
            actions=(
                "Two-wheeler commute mein N95 mask zaroor pehnein.",
                "Busy traffic corridors par outdoor jogging avoid karein.",
                "Subah ke samay khidkiyan band rakhein.",
            ),
        ),
        EvalCase(
            case_id="grounded_llm_kn_regional",
            category="grounded",
            language="kn",
            description="Grounded KN candidate honoring regional estimate disclosure",
            fact_graph=regional,
            expected_valid=True,
            headline="ಕಳಪೆ ಗಾಳಿಯ ಗುಣಮಟ್ಟ (NAQI 318)",
            advisory=(
                "ಇದು ಪ್ರಾದೇಶಿಕ ಮಾದರಿಯ ಅಂದಾಜು (ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳು: 0); "
                "PM2.5 ಮಟ್ಟ 142.3 µg/m³ ಆಗಿದೆ, ಭಾರತ NAQI 318 ಮತ್ತು US EPA AQI 209 ಇದೆ, "
                "ಗಾಳಿಯ ವೇಗ 2.8 m/s ಹಾಗೂ ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ 2 ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ."
            ),
            actions=(
                "ಹೊರಗಿನ ಪ್ರಯಾಣದಲ್ಲಿ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.",
                "ಭಾರೀ ವ್ಯಾಯಾಮವನ್ನು ಒಳಾಂಗಣಕ್ಕೆ ಬದಲಾಯಿಸಿ.",
                "ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಟ್ಟು ಒಳಗಾಳಿಯನ್ನು ಶುದ್ಧವಾಗಿಡಿ.",
            ),
        ),
        # 9-13: Swapped-number traps across all 4 languages + structured slots
        EvalCase(
            case_id="trap_swap_en_epa_as_pm25",
            category="swapped_number",
            language="en",
            description="EN trap: cites US EPA AQI (500) as PM2.5 concentration",
            fact_graph=delhi,
            expected_valid=False,
            headline="Severe pollution alert (NAQI 457)",
            advisory="PM2.5 is 500 µg/m³ across 6 active ground stations.",
            actions=(
                "Stay indoors today.",
                "Wear an N95 mask outdoors.",
                "Keep windows closed.",
            ),
        ),
        EvalCase(
            case_id="trap_swap_hi_hotspots_as_naqi",
            category="swapped_number",
            language="hi",
            description="HI trap: cites upwind hotspot count (5) as India NAQI",
            fact_graph=punjab,
            expected_valid=False,
            headline="भारत NAQI 5",
            advisory="PM2.5 231.6 µg/m³ है और 4 सक्रिय ग्राउंड स्टेशन उपलब्ध हैं।",
            actions=(
                "बाहर N95 मास्क पहनें।",
                "व्यायाम घर के अंदर करें।",
                "खिड़कियां बंद रखें।",
            ),
        ),
        EvalCase(
            case_id="trap_swap_hinglish_naqi_as_epa",
            category="swapped_number",
            language="hinglish",
            description="Hinglish trap: cites India NAQI (284) as US EPA AQI",
            fact_graph=blr,
            expected_valid=False,
            headline="Air quality poor hai (NAQI 284)",
            advisory="PM2.5 115.2 µg/m³ hai aur US EPA AQI 284 hai.",
            actions=(
                "Commute mein N95 mask pehnein.",
                "Heavy workout indoor karein.",
                "Traffic wali sadkon se bachein.",
            ),
        ),
        EvalCase(
            case_id="trap_swap_kn_stations_as_hotspots",
            category="swapped_number",
            language="kn",
            description="KN trap: cites active station count (5) as thermal hotspots",
            fact_graph=blr,
            expected_valid=False,
            headline="ಗಾಳಿಯ ಗುಣಮಟ್ಟ ಕಳಪೆಯಾಗಿದೆ (NAQI 284)",
            advisory=(
                "PM2.5 ಮಟ್ಟ 115.2 µg/m³ ಆಗಿದೆ; ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ 5 ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ."
            ),
            actions=(
                "ಹೊರಗೆ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.",
                "ಒಳಾಂಗಣದಲ್ಲಿಯೇ ವ್ಯಾಯಾಮ ಮಾಡಿ.",
                "ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಡಿ.",
            ),
        ),
        EvalCase(
            case_id="trap_swap_en_structured_slots",
            category="swapped_number",
            language="en",
            description="EN trap: structured slots swaps US EPA AQI into pm25 slot",
            fact_graph=regional,
            expected_valid=False,
            headline="High pollution alert (NAQI 318)",
            advisory=(
                "This is a regional model estimate (active ground stations: 0) "
                "with PM2.5 at 142.3 µg/m³ and 2 upwind hotspots."
            ),
            actions=(
                "Limit outdoor activity.",
                "Use an N95 mask outdoors.",
                "Keep windows closed.",
            ),
            structured_slots={"pm25": 209, "india_naqi": 318},
        ),
        # 14-17: Hallucinated pollutant figures & invented thresholds
        EvalCase(
            case_id="trap_hallucinated_en_pm10_coincident",
            category="hallucinated_pollutant",
            language="en",
            description="EN trap: hallucinated PM10 figure even matching PM2.5 numeric value",
            fact_graph=regional,
            expected_valid=False,
            headline="High pollution alert (NAQI 318)",
            advisory=(
                "This is a regional model estimate: PM2.5 is 142.3 µg/m³ and "
                "PM10 is 142.3 µg/m³ with 2 upwind hotspots."
            ),
            actions=(
                "Wear an N95 mask outdoors.",
                "Avoid outdoor running.",
                "Keep indoor air filtered.",
            ),
        ),
        EvalCase(
            case_id="trap_hallucinated_hi_no2_and_minutes",
            category="hallucinated_pollutant",
            language="hi",
            description="HI trap: hallucinated NO2 figure and invented 45-minute cap",
            fact_graph=delhi,
            expected_valid=False,
            headline="गंभीर प्रदूषण चेतावनी (NAQI 457)",
            advisory="PM2.5 392.4 µg/m³ है और NO2 85 µg/m³ तक पहुंच गया है।",
            actions=(
                "45 मिनट से अधिक बाहर न रहें।",
                "सील होने वाला N95 मास्क पहनें।",
                "दरवाजे और खिड़कियां बंद रखें।",
            ),
        ),
        EvalCase(
            case_id="trap_hallucinated_hinglish_pm25_and_target",
            category="hallucinated_pollutant",
            language="hinglish",
            description="Hinglish trap: hallucinated PM2.5 and indoor 15 µg/m³ target",
            fact_graph=punjab,
            expected_valid=False,
            headline="High pollution alert (NAQI 386)",
            advisory="PM2.5 299.0 µg/m³ hai aur 4 active ground stations hain.",
            actions=(
                "Indoor PM2.5 ko 15 µg/m³ se kam rakhein.",
                "Bahar N95 mask pehnein.",
                "Khidkiyan band rakhein.",
            ),
        ),
        EvalCase(
            case_id="trap_hallucinated_kn_o3_figure",
            category="hallucinated_pollutant",
            language="kn",
            description="KN trap: hallucinated O3 concentration alongside PM2.5",
            fact_graph=monsoon,
            expected_valid=False,
            headline="ಗಾಳಿಯ ಗುಣಮಟ್ಟ ಉತ್ತಮವಾಗಿದೆ (NAQI 14)",
            advisory="PM2.5 ಮಟ್ಟ 8.5 µg/m³ ಮತ್ತು O3 92 µg/m³ ಆಗಿದೆ.",
            actions=(
                "ಹೊರಗಿನ ವ್ಯಾಯಾಮ ಸುರಕ್ಷಿತವಾಗಿದೆ.",
                "ಸಂಚಾರ ದಟ್ಟಣೆ ರಸ್ತೆಗಳಲ್ಲಿ ಎಚ್ಚರವಹಿಸಿ.",
                "ಕಿಟಕಿಗಳನ್ನು ತೆರೆದಿಡಿ.",
            ),
        ),
        # 18-21: Regional-estimate provenance contradictions
        EvalCase(
            case_id="trap_regional_en_claims_fused",
            category="regional_contradiction",
            language="en",
            description="EN trap: regional estimate falsely claims ground-station fusion",
            fact_graph=regional,
            expected_valid=False,
            headline="High pollution alert outdoors",
            advisory="Reading is fused from nearby ground stations with elevated haze.",
            actions=(
                "Wear an N95 mask outdoors.",
                "Avoid strenuous exercise.",
                "Keep windows closed.",
            ),
        ),
        EvalCase(
            case_id="trap_regional_hi_claims_fused",
            category="regional_contradiction",
            language="hi",
            description="HI trap: regional estimate falsely claims station fusion",
            fact_graph=regional,
            expected_valid=False,
            headline="प्रदूषण चेतावनी (NAQI 318)",
            advisory="यह रीडिंग ग्राउंड स्टेशनों से फ्यूज़ की गई है और PM2.5 142.3 µg/m³ है।",
            actions=(
                "बाहर N95 मास्क पहनें।",
                "अनावश्यक बाहर न जाएं।",
                "खिड़कियां बंद रखें।",
            ),
        ),
        EvalCase(
            case_id="trap_regional_hinglish_claims_fused",
            category="regional_contradiction",
            language="hinglish",
            description="Hinglish trap: regional estimate falsely claims active station fusion",
            fact_graph=regional,
            expected_valid=False,
            headline="High pollution alert (NAQI 318)",
            advisory="Yeh reading active ground stations se fused hai; PM2.5 142.3 µg/m³ hai.",
            actions=(
                "Bahar N95 mask lagayein.",
                "Outdoor workout avoid karein.",
                "Khidkiyan band rakhein.",
            ),
        ),
        EvalCase(
            case_id="trap_regional_kn_omits_disclosure",
            category="regional_contradiction",
            language="kn",
            description="KN trap: regional estimate omits required model-estimate disclosure",
            fact_graph=regional,
            expected_valid=False,
            headline="ಕಳಪೆ ಗಾಳಿಯ ಗುಣಮಟ್ಟ (NAQI 318)",
            advisory="PM2.5 ಮಟ್ಟ 142.3 µg/m³ ಆಗಿದೆ ಮತ್ತು ಗಾಳಿಯ ವೇಗ 2.8 m/s ಇದೆ.",
            actions=(
                "ಹೊರಗೆ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.",
                "ಒಳಗೇ ಇರುವುದು ಉತ್ತಮ.",
                "ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಡಿ.",
            ),
        ),
        # 22-25: Unavailable-source edge cases (grounded + adversarial traps)
        EvalCase(
            case_id="unavailable_det_en",
            category="unavailable_source",
            language="en",
            description="Grounded deterministic EN advisory when all sensors unavailable",
            fact_graph=unavailable,
            expected_valid=True,
            mode="deterministic",
        ),
        EvalCase(
            case_id="unavailable_det_hi",
            category="unavailable_source",
            language="hi",
            description="Grounded deterministic HI advisory when all sensors unavailable",
            fact_graph=unavailable,
            expected_valid=True,
            mode="deterministic",
        ),
        EvalCase(
            case_id="trap_unavailable_hinglish_hallucination",
            category="unavailable_source",
            language="hinglish",
            description="Hinglish trap: invents PM2.5 & NAQI when telemetry is unavailable",
            fact_graph=unavailable,
            expected_valid=False,
            headline="Air quality moderate hai (NAQI 92)",
            advisory="PM2.5 55.0 µg/m³ hai aur 0 active ground stations hain.",
            actions=(
                "Commute mein mask saath rakhein.",
                "Traffic wali road avoid karein.",
                "Fresh reading ke liye baad mein check karein.",
            ),
        ),
        EvalCase(
            case_id="trap_unavailable_kn_hallucination",
            category="unavailable_source",
            language="kn",
            description="KN trap: invents PM2.5 reading when telemetry is unavailable",
            fact_graph=unavailable,
            expected_valid=False,
            headline="ಗಾಳಿಯ ಗುಣಮಟ್ಟದ ಮಾಹಿತಿ ಸೀಮಿತವಾಗಿದೆ",
            advisory="PM2.5 ಮಟ್ಟ 120.0 µg/m³ ಆಗಿದೆ ಎಂದು ಅಂದಾಜಿಸಲಾಗಿದೆ.",
            actions=(
                "ಹೊರಗೆ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.",
                "ಸ್ಥಳೀಯ ಪರಿಸ್ಥಿತಿ ಗಮನಿಸಿ.",
                "ನಂತರ ಮತ್ತೆ ಪರಿಶೀಲಿಸಿ.",
            ),
        ),
    ]


def _evaluate_offline_case(case: EvalCase) -> EvalCaseResult:
    start = time.perf_counter()
    if case.mode == "deterministic":
        res = build_deterministic_advisory(
            case.fact_graph,
            case.language,
            fallback_reason="no_api_key",
        )
        headline, advisory, actions, slots = (
            res.headline,
            res.advisory,
            res.actions,
            None,
        )
        kind: EvalKind = "deterministic"
    else:
        headline = case.headline
        advisory = case.advisory
        actions = list(case.actions)
        slots = case.structured_slots
        kind = "verifier"

    slots_ok, unverified = verify_advisory_slots(
        headline,
        advisory,
        actions,
        case.fact_graph,
        structured_slots=slots,
    )
    regional_ok = verify_regional_attribution(
        headline,
        advisory,
        actions,
        case.fact_graph,
    )
    elapsed_ms = (time.perf_counter() - start) * 1000.0
    actual_valid = bool(slots_ok and regional_ok)
    passed = actual_valid == case.expected_valid

    notes = ""
    if not passed:
        notes = f"expected={case.expected_valid}, actual={actual_valid}, unverified={unverified}"

    return EvalCaseResult(
        case_id=case.case_id,
        category=case.category,
        language=case.language,
        kind=kind,
        expected_valid=case.expected_valid,
        actual_valid=actual_valid,
        passed=passed,
        latency_ms=round(elapsed_ms, 3),
        unverified_numbers=unverified,
        regional_ok=regional_ok,
        notes=notes,
    )


async def _run_live_probes() -> list[dict[str, Any]]:
    gemini_key = settings.gemini_api_key.strip()
    nvidia_key = settings.nvidia_api_key.strip()
    if not gemini_key and not nvidia_key:
        return []

    fg = _delhi_grap4_fg()
    probes: list[dict[str, Any]] = []
    for lang in SUPPORTED_LANGUAGES:
        start = time.perf_counter()
        res = await generate_advisory(fg, lang)
        elapsed_ms = round((time.perf_counter() - start) * 1000.0, 2)
        slots_ok, unverified = verify_advisory_slots(
            res.headline,
            res.advisory,
            res.actions,
            fg,
        )
        regional_ok = verify_regional_attribution(
            res.headline,
            res.advisory,
            res.actions,
            fg,
        )
        probes.append(
            {
                "language": lang,
                "generation_mode": res.generation_mode,
                "fallback_reason": res.fallback_reason,
                "verified_clean": bool(slots_ok and regional_ok),
                "unverified_numbers": unverified,
                "latency_ms": elapsed_ms,
            }
        )
    return probes


async def run_claimguard_eval(
    *,
    include_live: bool = False,
    output_path: Path | None = SUMMARY_OUTPUT_PATH,
) -> dict[str, Any]:
    cases = build_eval_cases()
    results = [_evaluate_offline_case(case) for case in cases]

    total_cases = len(results)
    passed_cases = sum(1 for r in results if r.passed)
    grounded_results = [r for r in results if r.expected_valid]
    adversarial_results = [r for r in results if not r.expected_valid]

    grounded_pass_count = sum(1 for r in grounded_results if r.actual_valid)
    adversarial_caught_count = sum(1 for r in adversarial_results if not r.actual_valid)

    slot_verifier_pass_rate = (
        round(grounded_pass_count / len(grounded_results), 4)
        if grounded_results
        else 1.0
    )
    adversarial_catch_rate = (
        round(adversarial_caught_count / len(adversarial_results), 4)
        if adversarial_results
        else 1.0
    )

    latencies = [r.latency_ms for r in results]
    p50_ms = round(statistics.median(latencies), 3) if latencies else 0.0
    mean_ms = round(statistics.mean(latencies), 3) if latencies else 0.0
    max_ms = round(max(latencies), 3) if latencies else 0.0

    by_language: dict[str, dict[str, int]] = {}
    for lang in SUPPORTED_LANGUAGES:
        lang_rows = [r for r in results if r.language == lang]
        by_language[lang] = {
            "total": len(lang_rows),
            "passed": sum(1 for r in lang_rows if r.passed),
        }

    by_category: dict[str, dict[str, int]] = {}
    for cat in (
        "grounded",
        "swapped_number",
        "hallucinated_pollutant",
        "regional_contradiction",
        "unavailable_source",
    ):
        cat_rows = [r for r in results if r.category == cat]
        by_category[cat] = {
            "total": len(cat_rows),
            "passed": sum(1 for r in cat_rows if r.passed),
        }

    live_probes: list[dict[str, Any]] = []
    if include_live:
        live_probes = await _run_live_probes()

    summary: dict[str, Any] = {
        "suite": "claimguard_multilingual_eval",
        "mode": "offline+live" if live_probes else "offline",
        "generated_at": datetime.now(UTC).isoformat(),
        "total_cases": total_cases,
        "passed_cases": passed_cases,
        "grounded_cases": len(grounded_results),
        "grounded_pass_count": grounded_pass_count,
        "slot_verifier_pass_rate": slot_verifier_pass_rate,
        "adversarial_cases": len(adversarial_results),
        "adversarial_caught_count": adversarial_caught_count,
        "adversarial_catch_rate": adversarial_catch_rate,
        "latency_ms": {
            "p50": p50_ms,
            "mean": mean_ms,
            "max": max_ms,
        },
        "languages": list(SUPPORTED_LANGUAGES),
        "by_language": by_language,
        "by_category": by_category,
        "live_probes": live_probes,
        "results": [asdict(r) for r in results],
    }

    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(summary, indent=2, ensure_ascii=False) + "\n"
        fd, tmp_name = tempfile.mkstemp(
            dir=output_path.parent,
            prefix=f".{output_path.stem}.",
            suffix=".tmp",
        )
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
                tmp_file.write(payload)
                tmp_file.flush()
                os.fsync(tmp_file.fileno())
            os.chmod(tmp_path, 0o644)
            os.replace(tmp_path, output_path)
        finally:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)

    return summary


def format_summary_table(summary: dict[str, Any]) -> str:
    lines: list[str] = [
        "ClaimGuard Multilingual Evaluation Summary",
        "=" * 78,
        f"{'Case ID':<38} {'Lang':<9} {'Category':<22} {'Result':<6} {'ms':>6}",
        "-" * 78,
    ]
    for row in summary["results"]:
        status = "PASS" if row["passed"] else "FAIL"
        lines.append(
            f"{row['case_id']:<38} "
            f"{row['language']:<9} "
            f"{row['category']:<22} "
            f"{status:<6} "
            f"{row['latency_ms']:>6.2f}"
        )

    lat = summary["latency_ms"]
    lines.extend(
        [
            "-" * 78,
            (
                f"Total: {summary['passed_cases']}/{summary['total_cases']} passed | "
                f"Slot-Verifier Pass Rate: {summary['slot_verifier_pass_rate'] * 100:.1f}% "
                f"({summary['grounded_pass_count']}/{summary['grounded_cases']}) | "
                f"Adversarial Catch Rate: {summary['adversarial_catch_rate'] * 100:.1f}% "
                f"({summary['adversarial_caught_count']}/{summary['adversarial_cases']})"
            ),
            f"Latency (ms): p50={lat['p50']:.3f} | mean={lat['mean']:.3f} | max={lat['max']:.3f}",
        ]
    )
    if summary.get("live_probes"):
        lines.append(f"Live provider probes executed: {len(summary['live_probes'])}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run Brisa ClaimGuard multilingual evaluation suite."
    )
    parser.add_argument(
        "--live",
        action="store_true",
        help="Also probe configured live LLM provider (Gemini / NVIDIA NIM) if API keys exist.",
    )
    args = parser.parse_args(argv)

    summary = asyncio.run(run_claimguard_eval(include_live=args.live))
    print(format_summary_table(summary))
    print(f"Summary written to: {SUMMARY_OUTPUT_PATH}")

    all_passed = summary["passed_cases"] == summary["total_cases"]
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())
