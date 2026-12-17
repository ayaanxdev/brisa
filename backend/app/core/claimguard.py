from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import sqlite3
import time
from collections import deque
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import httpx

from app.config import settings
from app.db import db_session, grid_cell, prune_expired_cache_rows

LanguageCode = Literal["en", "hi", "hinglish", "kn"]
GenerationMode = Literal["llm_verified", "deterministic_fallback"]
FallbackReason = Literal["no_api_key", "provider_error", "slot_verification_failed"]

SUPPORTED_LANGUAGES: tuple[LanguageCode, ...] = ("en", "hi", "hinglish", "kn")

NVIDIA_NIM_ENDPOINT = "https://integrate.api.nvidia.com/v1/chat/completions"
NVIDIA_NIM_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b"
GEMINI_ENDPOINT = (
    "https://generativelanguage.googleapis.com/v1beta/models/"
    "gemini-2.5-flash:generateContent"
)

_NON_CLAIM_TOKEN_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?i)(?:(?<=[^\w])|^)(?:pm|पीएम|ಪಿಎಂ)\s*2\.5\b"), "PM_TWOFIVE_LABEL"),
    (re.compile(r"(?i)(?:(?<=[^\w])|^)(?:pm|पीएम|ಪಿಎಂ)\s*10\b"), "PM_TEN_LABEL"),
    (re.compile(r"(?i)(?:(?<=[^\w])|^)(?:kn|n|एन|ಎನ್)\s*9[59]\b"), "MASK_TOKEN"),
    (re.compile(r"(?i)(?:(?<=[^\w])|^)ffp\s*[23]\b"), "MASK_TOKEN"),
    (re.compile(r"(?i)(?:(?<=[^\w])|^)(?:no2|so2|co2|o3)\b"), "GAS_TOKEN"),
)

_NUMBER_TOKEN_RE = re.compile(
    r"(?<![A-Za-z_\d])(?:(?<!\d)-)?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)"
)
_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)

SlotField = Literal[
    "pm25",
    "india_naqi",
    "us_epa_aqi",
    "wind_speed",
    "wind_deg",
    "hotspots",
    "stations",
]

_SLOT_KEY_ALIASES: dict[str, SlotField] = {
    "pm25": "pm25",
    "pm25_ug_m3": "pm25",
    "india_naqi": "india_naqi",
    "naqi": "india_naqi",
    "us_epa_aqi": "us_epa_aqi",
    "epa_aqi": "us_epa_aqi",
    "wind_speed": "wind_speed",
    "wind_speed_ms": "wind_speed",
    "wind_deg": "wind_deg",
    "wind_direction_deg": "wind_deg",
    "hotspots": "hotspots",
    "upwind_hotspot_count": "hotspots",
    "stations": "stations",
    "active_station_count": "stations",
}

_SUFFIX_FIELD_PATTERNS: tuple[tuple[re.Pattern[str], SlotField], ...] = (
    (re.compile(r"^\s*(?:[µμu]g/m[³3])(?![A-Za-z0-9_])", re.IGNORECASE), "pm25"),
    (re.compile(r"^\s*m/s(?![A-Za-z0-9_])", re.IGNORECASE), "wind_speed"),
    (re.compile(r"^\s*(?:°(?!\s*[cf]\b)|deg(?:rees?)?(?![A-Za-z0-9_]))", re.IGNORECASE), "wind_deg"),
    (
        re.compile(
            r"^\s*(?:active\s+ground\s+stations?|ground\s+stations?|stations?|"
            r"सक्रिय\s+ग्राउंड\s+स्टेशन\S*|ग्राउंड\s+स्टेशन\S*|स्टेशन\S*|"
            r"ಸಕ್ರಿಯ\s+ನೆಲದ\s+ಕೇಂದ್ರ\S*|ನೆಲದ\s+ಕೇಂದ್ರ\S*|ಕೇಂದ್ರ\S*)",
            re.IGNORECASE,
        ),
        "stations",
    ),
    (
        re.compile(
            r"^\s*(?:upwind\s+(?:thermal\s+)?hotspots?|thermal\s+hotspots?|hotspots?|"
            r"थर्मल\s+हॉटस्पॉट\S*|हॉटस्पॉट\S*|ಉಷ್ಣ\s+ಹಾಟ್‌ಸ್ಪಾಟ್\S*|ಹಾಟ್‌ಸ್ಪಾಟ್\S*)",
            re.IGNORECASE,
        ),
        "hotspots",
    ),
)

_ATTACHED_UNIT_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"^\s*(?:[µμu]g/m[³3])(?![A-Za-z0-9_])", re.IGNORECASE), "ug/m3"),
    (re.compile(r"^\s*(?:mg/m[³3])(?![A-Za-z0-9_])", re.IGNORECASE), "mg/m3"),
    (re.compile(r"^\s*(?:ng/m[³3])(?![A-Za-z0-9_])", re.IGNORECASE), "ng/m3"),
    (re.compile(r"^\s*(?:ppm|ppb)(?![A-Za-z0-9_])", re.IGNORECASE), "ppm_ppb"),
    (re.compile(r"^\s*(?:m/s|mps)(?![A-Za-z0-9_])", re.IGNORECASE), "m/s"),
    (re.compile(r"^\s*(?:km/h|km/hr|kph|kmph)(?![A-Za-z0-9_])", re.IGNORECASE), "km/h"),
    (re.compile(r"^\s*(?:mph|mi/h)(?![A-Za-z0-9_])", re.IGNORECASE), "mph"),
    (re.compile(r"^\s*(?:knots?|kt)(?![A-Za-z0-9_])", re.IGNORECASE), "knots"),
    (
        re.compile(
            r"^\s*(?:°\s*[cf]|deg(?:rees?)?\s*[cf]|celsius|fahrenheit)(?![A-Za-z0-9_])",
            re.IGNORECASE,
        ),
        "temp_deg",
    ),
    (re.compile(r"^\s*(?:°(?!\s*[cf]\b)|deg(?:rees?)?(?![A-Za-z0-9_]))", re.IGNORECASE), "deg"),
    (re.compile(r"^\s*(?:%|percent(?![A-Za-z0-9_]))", re.IGNORECASE), "%"),
    (re.compile(r"^\s*(?:km|miles?)(?![A-Za-z0-9_])", re.IGNORECASE), "distance"),
    (
        re.compile(
            r"^\s*(?:hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?)(?![A-Za-z0-9_])",
            re.IGNORECASE,
        ),
        "time",
    ),
)

_EXPECTED_UNITS_BY_FIELD: dict[SlotField, frozenset[str]] = {
    "pm25": frozenset({"ug/m3"}),
    "wind_speed": frozenset({"m/s"}),
    "wind_deg": frozenset({"deg"}),
    "india_naqi": frozenset(),
    "us_epa_aqi": frozenset(),
    "hotspots": frozenset(),
    "stations": frozenset(),
}

_DIMENSIONED_FIELDS: frozenset[SlotField] = frozenset({"pm25", "wind_speed", "wind_deg"})
_INT_FIELDS: frozenset[SlotField] = frozenset(
    {"india_naqi", "us_epa_aqi", "hotspots", "stations"}
)

_PREFIX_FIELD_PATTERNS: tuple[tuple[re.Pattern[str], SlotField], ...] = (
    (re.compile(r"PM_TWOFIVE_LABEL", re.IGNORECASE), "pm25"),
    (
        re.compile(
            r"(?:us\s+epa\s+aqi|epa\s+aqi|us\s+aqi|us\s+epa)",
            re.IGNORECASE,
        ),
        "us_epa_aqi",
    ),
    (
        re.compile(
            r"(?:india\s+naqi|भारत\s+naqi|ಭಾರತ\s+naqi|\bnaqi\b)",
            re.IGNORECASE,
        ),
        "india_naqi",
    ),
    (
        re.compile(
            r"(?:wind\s+direction|wind\s+from|हवा\s+की\s+दिशा|ಗಾಳಿಯ\s+ದಿಕ್ಕು)",
            re.IGNORECASE,
        ),
        "wind_deg",
    ),
    (
        re.compile(
            r"(?:wind\s+speed|hawa\s+ki\s+speed|हवा\s+की\s+गति|ಗಾಳಿಯ\s+ವೇಗ|\bwind\b)",
            re.IGNORECASE,
        ),
        "wind_speed",
    ),
    (
        re.compile(
            r"(?:active\s+ground\s+stations?|ground\s+stations?|stations?|"
            r"सक्रिय\s+ग्राउंड\s+स्टेशन|ग्राउंड\s+स्टेशन|ಸಕ್ರಿಯ\s+ನೆಲದ\s+ಕೇಂದ್ರಗಳು|ನೆಲದ\s+ಕೇಂದ್ರಗಳು)",
            re.IGNORECASE,
        ),
        "stations",
    ),
    (
        re.compile(
            r"(?:upwind\s+(?:thermal\s+)?hotspots?|thermal\s+hotspots?|hotspots?|"
            r"हॉटस्पॉट|ಹಾಟ್‌ಸ್ಪಾಟ್)",
            re.IGNORECASE,
        ),
        "hotspots",
    ),
)

_REGIONAL_CONTRADICTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bfused\s+from\b", re.IGNORECASE),
    re.compile(r"\bground[- ]station\s+fused\b", re.IGNORECASE),
    re.compile(r"\bsensors?\s+fused\b", re.IGNORECASE),
    re.compile(r"\b(?:ground\s+)?stations?\s+se\s+fused\b", re.IGNORECASE),
    re.compile(r"\bbased\s+on\s+(?:active\s+|nearby\s+|local\s+)?(?:ground\s+)?stations?\b", re.IGNORECASE),
    re.compile(r"\bfrom\s+(?:active\s+|nearby\s+|local\s+)?ground\s+stations?\b", re.IGNORECASE),
    re.compile(r"\bmeasured\s+by\s+(?:local|nearby|ground)\s+stations?\b", re.IGNORECASE),
    re.compile(r"ग्राउंड\s+स्टेशनों?\s+से\s+फ्यूज़"),
    re.compile(r"स्टेशनों?\s+से\s+फ्यूज़"),
    re.compile(r"ನೆಲದ\s+ಕೇಂದ್ರಗಳಿಂದ\s+ಸಂಯೋಜಿತ"),
    re.compile(r"ಕೇಂದ್ರಗಳಿಂದ\s+ಸಂಯೋಜಿತ"),
)

_REGIONAL_REQUIRED_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\bregional(?:\s+model)?\s+estimate\b", re.IGNORECASE),
    re.compile(r"\bmodel\s+estimate\b", re.IGNORECASE),
    re.compile(r"\bsatellite\s+estimate\b", re.IGNORECASE),
    re.compile(r"क्षेत्रीय\s+(?:मॉडल\s+)?अनुमान"),
    re.compile(r"ಮಾದರಿಯ?\s*ಅಂದಾಜು"),
    re.compile(r"ಪ್ರಾದೇಶಿಕ\s+(?:ಮಾದರಿಯ\s+)?ಅಂದಾಜು"),
)


@dataclass(frozen=True)
class FactGraph:
    pm25_ug_m3: float | None
    india_naqi: int | None
    india_category: str | None
    us_epa_aqi: int | None
    us_category: str | None
    wind_speed_ms: float | None
    wind_direction_deg: float | None
    upwind_hotspot_count: int
    active_station_count: int
    is_regional_estimate: bool

    def float_slots(self) -> dict[str, float]:
        slots: dict[str, float] = {}
        for name, value in (
            ("pm25_ug_m3", self.pm25_ug_m3),
            ("wind_speed_ms", self.wind_speed_ms),
            ("wind_direction_deg", self.wind_direction_deg),
        ):
            if value is not None and math.isfinite(value):
                slots[name] = float(value)
        return slots

    def int_slots(self) -> dict[str, int]:
        slots: dict[str, int] = {
            "upwind_hotspot_count": int(self.upwind_hotspot_count),
            "active_station_count": int(self.active_station_count),
        }
        if self.india_naqi is not None:
            slots["india_naqi"] = int(self.india_naqi)
        if self.us_epa_aqi is not None:
            slots["us_epa_aqi"] = int(self.us_epa_aqi)
        return slots

    def verified_slots_dict(self) -> dict[str, Any]:
        return {
            k: v
            for k, v in asdict(self).items()
            if v is not None and (not isinstance(v, float) or math.isfinite(v))
        }


@dataclass(frozen=True)
class AdvisoryResult:
    language: LanguageCode
    headline: str
    advisory: str
    actions: list[str]
    verified_slots: dict[str, Any]
    generation_mode: GenerationMode
    fallback_reason: FallbackReason | None


_SEVERITY_POSITIVE_CONTRADICTION_RE = re.compile(
    r"\b(?:"
    r"excellent|pristine|spotless|ideal\s+for\s+outdoor|"
    r"safe\s+for\s+(?:everyone|all|most|outdoor)|"
    r"outdoor\s+(?:exercise|activity|workouts?)\s+(?:is|are)\s+safe|"
    r"no\s+health\s+risk|"
    r"air\s+quality\s+is\s+(?:good|satisfactory|healthy|excellent|clean)|"
    r"good\s+air\s+quality|"
    r"behtareen|shandaar|bilkul\s+saaf|"
    r"air\s+quality\s+(?:theek|achhi|badhiya|good)\s+hai|"
    r"bahar\s+(?:walk|exercise|khelna)\s+safe\s+hai"
    r")\b"
    r"|उत्कृष्ट|बेहतरीन|पूरी\s+तरह\s+साफ|बाहर\s+व्यायाम\s+सुरक्षित\s+है|"
    r"हवा\s+की\s+गुणवत्ता\s+(?:अच्छी|संतोषजनक|उत्तम)\s+है|"
    r"ಅತ್ಯುತ್ತಮ|ಹೊರಗಿನ\s+ವ್ಯಾಯಾಮ\s+ಸುರಕ್ಷಿತ|ಗಾಳಿಯ\s+ಗುಣಮಟ್ಟ\s+ಉತ್ತಮವಾಗಿದೆ",
    re.IGNORECASE,
)

_SEVERITY_ALARM_CONTRADICTION_RE = re.compile(
    r"\b(?:"
    r"severe\s+pollution|hazardous\s+air|stay\s+indoors|"
    r"avoid\s+(?:all\s+|unnecessary\s+)?outdoor\s+exposure"
    r")\b"
    r"|गंभीर\s+प्रदूषण|ಹೆಚ್ಚಿನ\s+ಮಾಲಿನ್ಯ\s+ಎಚ್ಚರಿಕೆ",
    re.IGNORECASE,
)


def _severity_band(fg: FactGraph) -> Literal["good", "moderate", "poor", "severe", "unknown"]:
    naqi = fg.india_naqi
    if naqi is not None:
        if naqi <= 100:
            return "good"
        if naqi <= 200:
            return "moderate"
        if naqi <= 300:
            return "poor"
        return "severe"
    epa = fg.us_epa_aqi
    if epa is not None:
        if epa <= 50:
            return "good"
        if epa <= 150:
            return "moderate"
        if epa <= 200:
            return "poor"
        return "severe"
    if fg.pm25_ug_m3 is not None and math.isfinite(fg.pm25_ug_m3):
        if fg.pm25_ug_m3 <= 60.0:
            return "good"
        if fg.pm25_ug_m3 <= 90.0:
            return "moderate"
        if fg.pm25_ug_m3 <= 120.0:
            return "poor"
        return "severe"
    return "unknown"


def _fmt_num(value: float | None, decimals: int = 1) -> str:
    if value is None:
        return "--"
    if isinstance(value, int):
        return str(value)
    if not math.isfinite(value):
        return "--"
    return f"{value:.{decimals}f}"


def _build_metrics_phrase(fg: FactGraph, lang: LanguageCode) -> str:
    pm_txt = _fmt_num(fg.pm25_ug_m3, 1)
    naqi_txt = _fmt_num(fg.india_naqi)
    epa_txt = _fmt_num(fg.us_epa_aqi)
    wind_txt = _fmt_num(fg.wind_speed_ms, 1)

    if lang == "hi":
        return (
            f"PM2.5 {pm_txt} µg/m³ है, भारत NAQI {naqi_txt} "
            f"({fg.india_category or 'अज्ञात'}) और US EPA AQI {epa_txt} है, "
            f"तथा हवा की गति {wind_txt} m/s है।"
        )
    if lang == "hinglish":
        return (
            f"PM2.5 {pm_txt} µg/m³ hai, India NAQI {naqi_txt} "
            f"({fg.india_category or 'Unknown'}) aur US EPA AQI {epa_txt} hai, "
            f"saath hi hawa ki speed {wind_txt} m/s hai."
        )
    if lang == "kn":
        return (
            f"PM2.5 ಮಟ್ಟ {pm_txt} µg/m³ ಆಗಿದೆ, ಭಾರತ NAQI {naqi_txt} "
            f"({fg.india_category or 'ಲಭ್ಯವಿಲ್ಲ'}) ಮತ್ತು US EPA AQI {epa_txt} ಇದೆ, "
            f"ಗಾಳಿಯ ವೇಗ {wind_txt} m/s ಆಗಿದೆ."
        )
    return (
        f"PM2.5 is {pm_txt} µg/m³ with India NAQI {naqi_txt} "
        f"({fg.india_category or 'Unavailable'}), US EPA AQI {epa_txt}, "
        f"and wind speed {wind_txt} m/s."
    )


def _provenance_sentence(fg: FactGraph, lang: LanguageCode) -> str:
    stations = fg.active_station_count
    hotspots = fg.upwind_hotspot_count
    if fg.is_regional_estimate:
        if lang == "hi":
            return (
                f"यह क्षेत्रीय मॉडल अनुमान है (सक्रिय ग्राउंड स्टेशन: {stations}); "
                f"हवा की दिशा में {hotspots} थर्मल हॉटस्पॉट हैं।"
            )
        if lang == "hinglish":
            return (
                f"Yeh regional model estimate hai (active ground stations: {stations}); "
                f"upwind mein {hotspots} thermal hotspots record hue hain."
            )
        if lang == "kn":
            return (
                f"ಇದು ಪ್ರಾದೇಶಿಕ ಮಾದರಿಯ ಅಂದಾಜು (ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳು: {stations}); "
                f"ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ {hotspots} ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ."
            )
        return (
            f"This is a regional model estimate (active ground stations: {stations}) "
            f"with {hotspots} upwind thermal hotspots."
        )

    if stations == 0:
        if lang == "hi":
            return (
                f"कोई सक्रिय ग्राउंड स्टेशन रीडिंग उपलब्ध नहीं है "
                f"(सक्रिय ग्राउंड स्टेशन: {stations}); "
                f"हवा की दिशा में {hotspots} थर्मल हॉटस्पॉट हैं।"
            )
        if lang == "hinglish":
            return (
                f"Abhi koi active ground station reading available nahi hai "
                f"(active ground stations: {stations}); "
                f"upwind mein {hotspots} thermal hotspots hain."
            )
        if lang == "kn":
            return (
                f"ಯಾವುದೇ ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರದ ಮಾಪನ ಲಭ್ಯವಿಲ್ಲ "
                f"(ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳು: {stations}); "
                f"ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ {hotspots} ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ."
            )
        return (
            f"No active ground-station readings are available "
            f"(active ground stations: {stations}), "
            f"with {hotspots} upwind thermal hotspots."
        )

    if lang == "hi":
        return (
            f"यह रीडिंग {stations} सक्रिय ग्राउंड स्टेशनों से फ्यूज़ की गई है; "
            f"हवा की दिशा में {hotspots} थर्मल हॉटस्पॉट हैं।"
        )
    if lang == "hinglish":
        return (
            f"Yeh reading {stations} active ground stations se fused hai; "
            f"upwind mein {hotspots} thermal hotspots hain."
        )
    if lang == "kn":
        return (
            f"ಈ ಮಾಪನವು {stations} ಸಕ್ರಿಯ ನೆಲದ ಕೇಂದ್ರಗಳಿಂದ ಸಂಯೋಜಿತವಾಗಿದೆ; "
            f"ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ {hotspots} ಉಷ್ಣ ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿವೆ."
        )
    return (
        f"Reading is fused from {stations} active ground stations, "
        f"with {hotspots} upwind thermal hotspots."
    )


def build_deterministic_advisory(
    fg: FactGraph,
    language: LanguageCode,
    *,
    fallback_reason: FallbackReason | None = None,
) -> AdvisoryResult:
    band = _severity_band(fg)
    metrics = _build_metrics_phrase(fg, language)
    provenance = _provenance_sentence(fg, language)

    index_badge = (
        f"NAQI {_fmt_num(fg.india_naqi)}"
        if fg.india_naqi is not None
        else f"EPA AQI {_fmt_num(fg.us_epa_aqi)}"
        if fg.us_epa_aqi is not None
        else "NAQI --"
    )

    headlines: dict[str, dict[LanguageCode, str]] = {
        "good": {
            "en": f"Air quality is {fg.india_category or 'Good'} ({index_badge})",
            "hi": f"हवा की गुणवत्ता संतोषजनक है ({index_badge})",
            "hinglish": f"Air quality abhi theek hai ({index_badge})",
            "kn": f"ಗಾಳಿಯ ಗುಣಮಟ್ಟ ಉತ್ತಮವಾಗಿದೆ ({index_badge})",
        },
        "moderate": {
            "en": f"Moderate air quality — sensitive groups take care ({index_badge})",
            "hi": f"मध्यम वायु गुणवत्ता — संवेदनशील लोग सावधानी बरतें ({index_badge})",
            "hinglish": f"Air quality moderate hai — sensitive log dhyaan rakhein ({index_badge})",
            "kn": f"ಮಧ್ಯಮ ಗಾಳಿಯ ಗುಣಮಟ್ಟ — ಸೂಕ್ಷ್ಮ ಆರೋಗ್ಯದವರು ಎಚ್ಚರವಹಿಸಿ ({index_badge})",
        },
        "poor": {
            "en": f"Poor air quality — wear an N95 mask outdoors ({index_badge})",
            "hi": f"खराब वायु गुणवत्ता — बाहर N95 मास्क पहनें ({index_badge})",
            "hinglish": f"Air quality poor hai — bahar N95 mask zaroor pehnein ({index_badge})",
            "kn": f"ಕಳಪೆ ಗಾಳಿಯ ಗುಣಮಟ್ಟ — ಹೊರಗೆ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ ({index_badge})",
        },
        "severe": {
            "en": f"High pollution alert — limit outdoor exposure ({index_badge})",
            "hi": f"प्रदूषण चेतावनी — बाहर जाने से बचें और N95 मास्क पहनें ({index_badge})",
            "hinglish": f"High pollution alert — bahar kam niklein aur N95 mask pehnein ({index_badge})",
            "kn": f"ಹೆಚ್ಚಿನ ಮಾಲಿನ್ಯ ಎಚ್ಚರಿಕೆ — ಹೊರಗಿನ ಓಡಾಟ ಕಡಿಮೆ ಮಾಡಿ ({index_badge})",
        },
        "unknown": {
            "en": "Air quality telemetry currently limited",
            "hi": "वायु गुणवत्ता डेटा अभी सीमित है",
            "hinglish": "Air quality data abhi limited hai",
            "kn": "ಗಾಳಿಯ ಗುಣಮಟ್ಟದ ಮಾಹಿತಿ ಸದ್ಯಕ್ಕೆ ಸೀಮಿತವಾಗಿದೆ",
        },
    }

    actions_by_band: dict[str, dict[LanguageCode, list[str]]] = {
        "good": {
            "en": [
                "Outdoor exercise and normal commutes are safe for most people.",
                "Sensitive individuals can keep a light mask handy near heavy traffic.",
                (
                    f"Stay alert for smoke plumes ({fg.upwind_hotspot_count} upwind hotspots)."
                    if fg.upwind_hotspot_count > 0
                    else "Cross-ventilate indoor rooms while wind dispersion remains steady."
                ),
            ],
            "hi": [
                "बाहर व्यायाम और सामान्य आवागमन अधिकांश लोगों के लिए सुरक्षित है।",
                "अधिक ट्रैफिक वाले मार्गों पर संवेदनशील व्यक्ति मास्क साथ रखें।",
                (
                    f"हवा की दिशा में {fg.upwind_hotspot_count} हॉटस्पॉट हैं, धुएं के प्रति सतर्क रहें।"
                    if fg.upwind_hotspot_count > 0
                    else "कमरे में ताज़ी हवा के लिए वेंटिलेशन खुला रख सकते हैं।"
                ),
            ],
            "hinglish": [
                "Bahar walk, exercise aur normal commute zyada tar logon ke liye safe hai.",
                "Heavy traffic wali roads par sensitive log mask saath rakhein.",
                (
                    f"Upwind mein {fg.upwind_hotspot_count} hotspots hain, smoke plume par nazar rakhein."
                    if fg.upwind_hotspot_count > 0
                    else "Ghar mein cross-ventilation khula rakh sakte hain."
                ),
            ],
            "kn": [
                "ಹೊರಗಿನ ವ್ಯಾಯಾಮ ಮತ್ತು ಸಾಮಾನ್ಯ ಪ್ರಯಾಣ ಬಹುತೇಕರಿಗೆ ಸುರಕ್ಷಿತವಾಗಿದೆ.",
                "ಹೆಚ್ಚು ವಾಹನ ದಟ್ಟಣೆ ಇರುವ ರಸ್ತೆಗಳಲ್ಲಿ ಸೂಕ್ಷ್ಮ ಆರೋಗ್ಯದವರು ಮಾಸ್ಕ್ ಬಳಸಿ.",
                (
                    f"ಗಾಳಿಯ ದಿಕ್ಕಿನಲ್ಲಿ {fg.upwind_hotspot_count} ಹಾಟ್‌ಸ್ಪಾಟ್‌ಗಳಿರುವುದರಿಂದ ಹೊಗೆಯ ಬಗ್ಗೆ ಎಚ್ಚರವಿರಲಿ."
                    if fg.upwind_hotspot_count > 0
                    else "ಮನೆಯೊಳಗೆ ತಾಜಾ ಗಾಳಿಗಾಗಿ ಕಿಟಕಿಗಳನ್ನು ತೆರೆದಿಡಬಹುದು."
                ),
            ],
        },
        "moderate": {
            "en": [
                "Reduce prolonged strenuous exertion outdoors; prefer shaded or low-traffic routes.",
                "Wear a well-fitted N95 mask on two-wheeler or open-air commutes.",
                "Keep windows closed along busy roads and monitor symptoms if asthmatic.",
            ],
            "hi": [
                "बाहर लंबे समय तक भारी व्यायाम कम करें और कम ट्रैफिक वाले रास्ते चुनें।",
                "दोपहिया या खुले सफर में फिट होने वाला N95 मास्क पहनें।",
                "व्यस्त सड़कों के पास खिड़कियां बंद रखें और सांस से जुड़े लक्षणों पर ध्यान दें।",
            ],
            "hinglish": [
                "Bahar lamba heavy workout kam karein aur low-traffic route chunein.",
                "Two-wheeler ya open commute ke liye proper N95 mask pehnein.",
                "Busy roads ke paas khidkiyan band rakhein aur asthma symptoms par dhyaan dein.",
            ],
            "kn": [
                "ಹೊರಗೆ ದೀರ್ಘಕಾಲದ ಕಠಿಣ ವ್ಯಾಯಾಮ ಕಡಿಮೆ ಮಾಡಿ; ಕಡಿಮೆ ಟ್ರಾಫಿಕ್ ಮಾರ್ಗ ಬಳಸಿ.",
                "ದ್ವಿಚಕ್ರ ವಾಹನ ಅಥವಾ ತೆರೆದ ಪ್ರಯಾಣದಲ್ಲಿ ಸರಿಯಾದ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.",
                "ದಟ್ಟಣೆಯ ರಸ್ತೆಗಳ ಬಳಿ ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಡಿ ಮತ್ತು ಉಸಿರಾಟದ ಲಕ್ಷಣಗಳನ್ನು ಗಮನಿಸಿ.",
            ],
        },
        "poor": {
            "en": [
                "Wear a snug N95 mask during all outdoor travel and commutes.",
                "Move workouts indoors and avoid roadside walking or cycling.",
                "Use vehicle cabin recirculation mode and keep indoor air filtered if available.",
            ],
            "hi": [
                "बाहर सभी यात्रा और आवागमन के दौरान अच्छी फिटिंग वाला N95 मास्क पहनें।",
                "व्यायाम घर के अंदर करें और मुख्य सड़कों के किनारे चलने से बचें।",
                "वाहन में एयर रीसर्कुलेशन चालू रखें और घर की हवा साफ रखें।",
            ],
            "hinglish": [
                "Bahar har travel aur commute mein snug N95 mask pehnein.",
                "Exercise indoor shift karein aur main roads ke paas walking avoid karein.",
                "Gaadi mein cabin air recirculation on rakhein aur ghar ke andar rahein.",
            ],
            "kn": [
                "ಹೊರಗಿನ ಎಲ್ಲಾ ಪ್ರಯಾಣದಲ್ಲೂ ಬಿಗಿಯಾದ N95 ಮಾಸ್ಕ್ ಧರಿಸಿ.",
                "ವ್ಯಾಯಾಮವನ್ನು ಒಳಾಂಗಣಕ್ಕೆ ಬದಲಾಯಿಸಿ ಮತ್ತು ರಸ್ತೆಬದಿ ನಡಿಗೆ ತಪ್ಪಿಸಿ.",
                "ವಾಹನದಲ್ಲಿ ಒಳಗಾಳಿ ಮರುಬಳಕೆ (recirculation) ಮೋಡ್ ಬಳಸಿ.",
            ],
        },
        "severe": {
            "en": [
                "Avoid unnecessary outdoor exposure; children, elderly, and respiratory patients should stay indoors.",
                "Use a sealed N95 mask if outdoor commute is unavoidable.",
                "Keep doors and windows sealed and run indoor air filtration if available.",
            ],
            "hi": [
                "अनावश्यक रूप से बाहर न निकलें; बच्चे, बुजुर्ग और श्वसन रोगी घर के अंदर रहें।",
                "यदि बाहर जाना जरूरी हो तो अच्छी तरह सील होने वाला N95 मास्क पहनें।",
                "दरवाजे व खिड़कियां बंद रखें और उपलब्ध होने पर एयर प्यूरीफायर चलाएं।",
            ],
            "hinglish": [
                "Zaroori na ho toh bahar na niklein; bachche, buzurg aur asthma patients indoor rahein.",
                "Agar commute majboori ho toh sealed N95 mask zaroor lagayein.",
                "Darwaze aur khidkiyan band rakhein aur indoor air purifier use karein.",
            ],
            "kn": [
                "ಅನಗತ್ಯ ಹೊರಗಿನ ಓಡಾಟ ತಪ್ಪಿಸಿ; ಮಕ್ಕಳು, ಹಿರಿಯರು ಮತ್ತು ಉಸಿರಾಟದ ತೊಂದರೆ ಇರುವವರು ಒಳಗೇ ಇರಿ.",
                "ಪ್ರಯಾಣ ಅನಿವಾರ್ಯವಾದರೆ ಬಿಗಿಯಾಗಿ ಮುಚ್ಚುವ N95 ಮಾಸ್ಕ್ ಬಳಸಿ.",
                "ಬಾಗಿಲು-ಕಿಟಕಿಗಳನ್ನು ಮುಚ್ಚಿಡಿ ಮತ್ತು ಲಭ್ಯವಿದ್ದರೆ ಏರ್ ಫಿಲ್ಟರ್ ಬಳಸಿ.",
            ],
        },
        "unknown": {
            "en": [
                "Ground sensor telemetry is currently unavailable; verify local conditions visually.",
                "Carry an N95 mask if haze or smoke is visible during your commute.",
                "Check back once nearby stations report fresh readings.",
            ],
            "hi": [
                "ग्राउंड सेंसर डेटा अभी उपलब्ध नहीं है; स्थानीय स्थिति देखकर सावधानी बरतें।",
                "यात्रा के समय धुंध या धुआं दिखने पर N95 मास्क साथ रखें।",
                "नजदीकी स्टेशनों से नया डेटा आने पर दोबारा जांचें।",
            ],
            "hinglish": [
                "Ground sensor data abhi available nahi hai; local visibility dekh kar savdhani rakhein.",
                "Commute mein dhundh ya dhuaan dikhe toh N95 mask use karein.",
                "Thodi der baad fresh station reading ke liye dobara check karein.",
            ],
            "kn": [
                "ನೆಲದ ಸೆನ್ಸಾರ್ ಮಾಹಿತಿ ಸದ್ಯ ಲಭ್ಯವಿಲ್ಲ; ಸ್ಥಳೀಯ ಪರಿಸ್ಥಿತಿ ಗಮನಿಸಿ ಎಚ್ಚರವಹಿಸಿ.",
                "ಪ್ರಯಾಣದ ವೇಳೆ ಹೊಗೆ ಅಥವಾ ಮಂಜು ಕಂಡುಬಂದರೆ N95 ಮಾಸ್ಕ್ ಬಳಸಿ.",
                "ಹತ್ತಿರದ ಕೇಂದ್ರಗಳಿಂದ ಹೊಸ ಮಾಹಿತಿ ಬಂದ ನಂತರ ಮತ್ತೆ ಪರಿಶೀಲಿಸಿ.",
            ],
        },
    }

    advisory = f"{metrics} {provenance}".strip()
    return AdvisoryResult(
        language=language,
        headline=headlines[band][language],
        advisory=advisory,
        actions=actions_by_band[band][language],
        verified_slots=fg.verified_slots_dict(),
        generation_mode="deterministic_fallback",
        fallback_reason=fallback_reason,
    )


def _strip_non_claim_tokens(text: str) -> str:
    cleaned = text
    for pattern, replacement in _NON_CLAIM_TOKEN_PATTERNS:
        cleaned = pattern.sub(replacement, cleaned)
    return cleaned


def extract_numeric_claims(text: str) -> list[float]:
    cleaned = _strip_non_claim_tokens(text)
    values: list[float] = []
    for raw in _NUMBER_TOKEN_RE.findall(cleaned):
        normalized = raw.replace(",", "")
        try:
            num = float(normalized)
        except ValueError:
            continue
        if math.isfinite(num):
            values.append(num)
    return values


_DISALLOWED_POLLUTANT_RE = re.compile(r"\b(?:PM_TEN_LABEL|GAS_TOKEN)\b")
_PM_TWOFIVE_TOKEN_RE = re.compile(r"\bPM_TWOFIVE_LABEL\b")


def _extract_attached_unit(suffix: str) -> str | None:
    for pattern, unit in _ATTACHED_UNIT_PATTERNS:
        if pattern.search(suffix):
            return unit
    return None


def _infer_claim_field(prefix: str, suffix: str) -> SlotField | None:
    disallowed_matches = list(_DISALLOWED_POLLUTANT_RE.finditer(prefix))
    if disallowed_matches:
        last_disallowed = disallowed_matches[-1].end()
        pm25_matches = list(_PM_TWOFIVE_TOKEN_RE.finditer(prefix))
        last_pm25 = pm25_matches[-1].end() if pm25_matches else -1
        if last_disallowed > last_pm25:
            return None

    selected_field: SlotField | None = None
    # Prefer an explicit unit/noun suffix immediately following the number.
    for pattern, field in _SUFFIX_FIELD_PATTERNS:
        if pattern.search(suffix):
            selected_field = field
            break

    if selected_field is None:
        best_pos = -1
        for pattern, field in _PREFIX_FIELD_PATTERNS:
            for match in pattern.finditer(prefix):
                if match.end() > best_pos:
                    best_pos = match.end()
                    selected_field = field

    if selected_field is None:
        return None

    if selected_field == "pm25" and _DISALLOWED_POLLUTANT_RE.search(suffix):
        return None

    attached_unit = _extract_attached_unit(suffix)
    if selected_field in _DIMENSIONED_FIELDS:
        if attached_unit is None or attached_unit not in _EXPECTED_UNITS_BY_FIELD[selected_field]:
            return None
    elif attached_unit is not None:
        return None

    return selected_field


def extract_tagged_numeric_claims(text: str) -> list[tuple[SlotField | None, int | float]]:
    cleaned = _strip_non_claim_tokens(text)
    matches = list(_NUMBER_TOKEN_RE.finditer(cleaned))
    claims: list[tuple[SlotField | None, int | float]] = []
    prev_end = 0
    for idx, match in enumerate(matches):
        normalized = match.group(0).replace(",", "")
        try:
            num: int | float = (
                float(normalized) if "." in normalized else int(normalized)
            )
        except (ValueError, OverflowError):
            prev_end = match.end()
            continue
        if isinstance(num, float) and not math.isfinite(num):
            prev_end = match.end()
            continue

        raw_prefix = cleaned[prev_end : match.start()]
        last_sep = max(
            raw_prefix.rfind("."),
            raw_prefix.rfind(";"),
            raw_prefix.rfind(","),
            raw_prefix.rfind("\n"),
            raw_prefix.rfind("|"),
        )
        prefix = raw_prefix[last_sep + 1 :] if last_sep >= 0 else raw_prefix

        next_start = matches[idx + 1].start() if idx + 1 < len(matches) else len(cleaned)
        raw_suffix = cleaned[match.end() : next_start]
        first_sep_positions = [
            pos
            for pos in (
                raw_suffix.find("."),
                raw_suffix.find(";"),
                raw_suffix.find(","),
                raw_suffix.find("\n"),
                raw_suffix.find("|"),
                raw_suffix.find(")"),
            )
            if pos >= 0
        ]
        suffix_limit = min(first_sep_positions) if first_sep_positions else len(raw_suffix)
        suffix = raw_suffix[:suffix_limit]

        claims.append((_infer_claim_field(prefix, suffix), num))
        prev_end = match.end()
    return claims


def _is_field_value_grounded(field: SlotField, value: float, fg: FactGraph) -> bool:
    if isinstance(value, bool):
        return False

    int_map: dict[SlotField, int | None] = {
        "india_naqi": fg.india_naqi,
        "us_epa_aqi": fg.us_epa_aqi,
        "hotspots": fg.upwind_hotspot_count,
        "stations": fg.active_station_count,
    }
    if field in int_map:
        expected = int_map[field]
        if expected is None:
            return False
        if isinstance(value, int):
            return value == expected
        return math.isfinite(value) and value.is_integer() and int(value) == expected

    float_map: dict[SlotField, float | None] = {
        "pm25": fg.pm25_ug_m3,
        "wind_speed": fg.wind_speed_ms,
        "wind_deg": fg.wind_direction_deg,
    }
    expected_f = float_map.get(field)
    if expected_f is None or not math.isfinite(expected_f):
        return False

    try:
        value_f = float(value)
    except (TypeError, ValueError, OverflowError):
        return False
    if not math.isfinite(value_f):
        return False

    candidates = (
        expected_f,
        round(expected_f, 1),
        float(round(expected_f)),
        float(math.floor(expected_f + 0.5)),
    )
    return any(abs(value_f - cand) <= 0.055 for cand in candidates)


def _parse_slot_numeric(raw_val: Any, canonical: SlotField) -> int | float | None:
    if raw_val is None or isinstance(raw_val, bool):
        return None
    if canonical in _INT_FIELDS:
        if isinstance(raw_val, int):
            return raw_val
        if isinstance(raw_val, float):
            if math.isfinite(raw_val) and raw_val.is_integer():
                return int(raw_val)
            return None
        if isinstance(raw_val, str):
            stripped = raw_val.strip()
            try:
                return int(stripped)
            except (ValueError, OverflowError):
                return None
        return None
    try:
        num_val = float(raw_val)
    except (TypeError, ValueError, OverflowError):
        return None
    return num_val if math.isfinite(num_val) else None


def verify_advisory_slots(
    headline: str,
    advisory: str,
    actions: list[str],
    fg: FactGraph,
    structured_slots: dict[str, Any] | None = None,
) -> tuple[bool, list[float]]:
    if structured_slots is not None:
        for key, raw_val in structured_slots.items():
            canonical = _SLOT_KEY_ALIASES.get(key)
            if canonical is None:
                return (False, [])
            parsed = _parse_slot_numeric(raw_val, canonical)
            if parsed is None:
                return (False, [])
            if not _is_field_value_grounded(canonical, parsed, fg):
                try:
                    failed_num = float(parsed)
                except OverflowError:
                    return (False, [])
                return (False, [failed_num] if math.isfinite(failed_num) else [])

    combined = "\n".join([headline, advisory, *actions])
    claims = extract_tagged_numeric_claims(combined)
    unverified: list[float] = []
    for field, num in claims:
        if field is None or not _is_field_value_grounded(field, num, fg):
            try:
                unverified.append(float(num))
            except OverflowError:
                unverified.append(math.inf)
    return (len(unverified) == 0, unverified)


def verify_regional_attribution(
    headline: str,
    advisory: str,
    actions: list[str],
    fg: FactGraph,
) -> bool:
    if not fg.is_regional_estimate:
        return True
    combined = "\n".join([headline, advisory, *actions])
    if any(pattern.search(combined) for pattern in _REGIONAL_CONTRADICTION_PATTERNS):
        return False
    return any(pattern.search(combined) for pattern in _REGIONAL_REQUIRED_PATTERNS)


def verify_severity_consistency(
    headline: str,
    advisory: str,
    actions: list[str],
    fg: FactGraph,
) -> bool:
    band = _severity_band(fg)
    combined = "\n".join([headline, advisory, *actions])
    if band in ("moderate", "poor", "severe") and _SEVERITY_POSITIVE_CONTRADICTION_RE.search(
        combined
    ):
        return False
    return not (band == "good" and _SEVERITY_ALARM_CONTRADICTION_RE.search(combined))


def _build_llm_prompt(fg: FactGraph, language: LanguageCode) -> tuple[str, str]:
    lang_names: dict[LanguageCode, str] = {
        "en": "English",
        "hi": "Hindi (Devanagari script)",
        "hinglish": "Hinglish (conversational Hindi in Latin script)",
        "kn": "Kannada (Kannada script)",
    }
    system_prompt = (
        "You are ClaimGuard, a strict air-quality health advisor. "
        "Return ONLY valid JSON with keys: headline (string), advisory (string), "
        "actions (array of 3 concise strings covering outdoor, commute, and mask advice), "
        "and optional slots (object mapping any cited field among pm25, india_naqi, "
        "us_epa_aqi, wind_speed, wind_deg, hotspots, stations to its FactGraph value). "
        "CRITICAL GROUNDING RULE: Every numeric value you mention MUST match its exact "
        "field in FactGraph JSON (do NOT invent durations, distances, percentages, years, "
        "or thresholds not in FactGraph). Pollutant names like PM2.5 and mask names like N95 "
        "are permitted. If is_regional_estimate is true, explicitly state that it is a "
        "regional model estimate and never claim ground-station fusion."
    )
    user_prompt = (
        f"Target language: {lang_names[language]}\n"
        f"FactGraph JSON:\n{json.dumps(asdict(fg), ensure_ascii=False)}\n"
        "Respond with JSON only."
    )
    return system_prompt, user_prompt


def _parse_llm_json(
    raw_text: str,
) -> tuple[str, str, list[str], dict[str, Any] | None]:
    cleaned = _THINK_BLOCK_RE.sub("", raw_text).strip()
    cleaned = _CODE_FENCE_RE.sub("", cleaned).strip()
    payload = json.loads(cleaned)
    if not isinstance(payload, dict):
        raise TypeError("LLM payload must be a JSON object")

    headline = payload.get("headline")
    advisory = payload.get("advisory")
    actions = payload.get("actions")
    slots = payload.get("slots")
    if (
        not isinstance(headline, str)
        or not headline.strip()
        or not isinstance(advisory, str)
        or not advisory.strip()
        or not isinstance(actions, list)
        or len(actions) < 3
        or not all(isinstance(item, str) and item.strip() for item in actions[:3])
    ):
        raise ValueError("LLM JSON missing required string/list fields")
    if slots is not None and not isinstance(slots, dict):
        raise TypeError("LLM slots field must be a JSON object")

    cleaned_actions = [item.strip() for item in actions[:4] if isinstance(item, str) and item.strip()]
    if len(cleaned_actions) < 3:
        raise ValueError("LLM JSON must include at least 3 non-empty actions")

    return (
        headline.strip(),
        advisory.strip(),
        cleaned_actions,
        slots,
    )


async def _call_gemini(
    api_key: str,
    system_prompt: str,
    user_prompt: str,
    timeout_seconds: float,
) -> tuple[str, str, list[str], dict[str, Any] | None]:
    payload = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
        "generationConfig": {
            "temperature": 0.2,
            "responseMimeType": "application/json",
        },
    }
    timeout = httpx.Timeout(timeout_seconds)
    async with httpx.AsyncClient(timeout=timeout) as client:
        response = await client.post(
            GEMINI_ENDPOINT,
            headers={
                "Content-Type": "application/json",
                "x-goog-api-key": api_key,
            },
            json=payload,
        )
        response.raise_for_status()
        body = response.json()

    text = body["candidates"][0]["content"]["parts"][0]["text"]
    if not isinstance(text, str):
        raise TypeError("Unexpected Gemini content shape")
    return _parse_llm_json(text)


async def _call_nvidia(
    api_key: str,
    system_prompt: str,
    user_prompt: str,
    timeout_seconds: float,
) -> tuple[str, str, list[str], dict[str, Any] | None]:
    payload = {
        "model": NVIDIA_NIM_MODEL,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": 0.2,
        "max_tokens": 500,
    }
    timeout = httpx.Timeout(timeout_seconds)
    async with httpx.AsyncClient(timeout=timeout) as client:
        response = await client.post(
            NVIDIA_NIM_ENDPOINT,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
            json=payload,
        )
        response.raise_for_status()
        body = response.json()

    text = body["choices"][0]["message"]["content"]
    if not isinstance(text, str):
        raise TypeError("Unexpected NVIDIA NIM content shape")
    return _parse_llm_json(text)


_provider_cooldown_until: dict[str, float] = {}
_llm_call_timestamps: deque[float] = deque()


def reset_provider_cooldowns() -> None:
    """Clear active LLM provider quota cooldowns (primarily for tests)."""
    _provider_cooldown_until.clear()


def reset_llm_hourly_calls() -> None:
    """Clear tracked hourly external LLM call timestamps (primarily for tests)."""
    _llm_call_timestamps.clear()


def _consume_hourly_llm_budget(*, now: float | None = None) -> bool:
    limit = int(settings.llm_hourly_max_calls)
    if limit <= 0:
        return False
    current = time.monotonic() if now is None else now
    cutoff = current - 3600.0
    while _llm_call_timestamps and _llm_call_timestamps[0] <= cutoff:
        _llm_call_timestamps.popleft()
    if len(_llm_call_timestamps) >= limit:
        return False
    _llm_call_timestamps.append(current)
    return True


def _is_quota_error(exc: Exception) -> bool:
    if not isinstance(exc, httpx.HTTPStatusError):
        return False
    status = exc.response.status_code
    if status == 429:
        return True
    if status in (402, 403):
        try:
            body = exc.response.text.lower()
        except (httpx.ResponseNotRead, AttributeError):
            body = ""
        return any(
            token in body
            for token in ("quota", "resource_exhausted", "rate limit", "rate_limit")
        )
    return False


def advisory_aqi_bucket(fg: FactGraph) -> str:
    naqi = fg.india_naqi
    if naqi is not None:
        if naqi <= 50:
            band = "good"
        elif naqi <= 100:
            band = "satisfactory"
        elif naqi <= 200:
            band = "moderate"
        elif naqi <= 300:
            band = "poor"
        elif naqi <= 400:
            band = "very_poor"
        else:
            band = "severe"
    else:
        band = _severity_band(fg)
    origin = "regional" if fg.is_regional_estimate else "station"
    return f"{band}:{origin}"


def advisory_cache_key(
    fg: FactGraph,
    language: LanguageCode,
    *,
    lat: float | None = None,
    lon: float | None = None,
    now: datetime | None = None,
) -> str:
    current = now if now is not None else datetime.now(UTC)
    window_30m = int(current.timestamp() // 1800)
    bucket = advisory_aqi_bucket(fg)
    digest = hashlib.sha256(
        json.dumps(asdict(fg), sort_keys=True).encode("utf-8")
    ).hexdigest()[:16]
    if lat is not None and lon is not None and math.isfinite(lat) and math.isfinite(lon):
        g_lat, g_lon = grid_cell(lat, lon)
        cell = f"{g_lat:.2f},{g_lon:.2f}"
    else:
        cell = "global"
    return f"adv:{cell}:{digest}:{bucket}:{language}:{window_30m}"


def get_cached_advisory(
    cache_key: str,
    *,
    max_age_minutes: int = 30,
) -> AdvisoryResult | None:
    cutoff = datetime.now(UTC) - timedelta(minutes=max_age_minutes)
    try:
        with db_session() as conn:
            row = conn.execute(
                "SELECT payload_json, fetched_at FROM advisory_cache WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
    except (sqlite3.Error, ValueError):
        return
    if row is None:
        return None
    try:
        fetched_at = datetime.fromisoformat(row["fetched_at"])
        if fetched_at.tzinfo is None:
            fetched_at = fetched_at.replace(tzinfo=UTC)
        if fetched_at < cutoff:
            return None
        payload = json.loads(row["payload_json"])
        if not isinstance(payload, dict):
            return None
        return AdvisoryResult(
            language=payload["language"],
            headline=str(payload["headline"]),
            advisory=str(payload["advisory"]),
            actions=[str(item) for item in payload["actions"]],
            verified_slots=dict(payload["verified_slots"]),
            generation_mode=payload["generation_mode"],
            fallback_reason=payload.get("fallback_reason"),
        )
    except (KeyError, TypeError, ValueError):
        return None


def save_cached_advisory(
    cache_key: str,
    result: AdvisoryResult,
    *,
    max_age_minutes: int = 30,
) -> None:
    now_dt = datetime.now(UTC)
    now = now_dt.isoformat()
    encoded = json.dumps(asdict(result), ensure_ascii=False)
    try:
        with db_session() as conn:
            conn.execute(
                """
                INSERT INTO advisory_cache (cache_key, payload_json, fetched_at)
                VALUES (?, ?, ?)
                ON CONFLICT(cache_key) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    fetched_at = excluded.fetched_at
                """,
                (cache_key, encoded, now),
            )
            prune_expired_cache_rows(
                conn,
                "advisory_cache",
                max_age_minutes=max_age_minutes,
                now=now_dt,
            )
    except (sqlite3.Error, ValueError):
        return


async def generate_advisory(
    fg: FactGraph,
    language: LanguageCode = "en",
) -> AdvisoryResult:
    gemini_key = settings.gemini_api_key.strip()
    nvidia_key = settings.nvidia_api_key.strip()
    if not gemini_key and not nvidia_key:
        return build_deterministic_advisory(
            fg,
            language,
            fallback_reason="no_api_key",
        )

    now_mono = time.monotonic()
    providers = [
        (name, caller, key)
        for name, caller, key in (
            ("gemini", _call_gemini, gemini_key),
            ("nvidia", _call_nvidia, nvidia_key),
        )
        if key and _provider_cooldown_until.get(name, 0.0) <= now_mono
    ]
    if not providers:
        return build_deterministic_advisory(
            fg,
            language,
            fallback_reason="provider_error",
        )

    system_prompt, user_prompt = _build_llm_prompt(fg, language)
    configured_timeout = float(settings.claimguard_timeout_seconds)
    timeout_seconds = (
        configured_timeout if math.isfinite(configured_timeout) and configured_timeout > 0 else 8.0
    )

    fallback_reason: FallbackReason = "provider_error"
    for name, caller, key in providers:
        # Recheck cooldown right before invoking to respect concurrent 429s mid-loop.
        if _provider_cooldown_until.get(name, 0.0) > time.monotonic():
            continue
        if not _consume_hourly_llm_budget():
            break
        try:
            llm_output = await asyncio.wait_for(
                caller(key, system_prompt, user_prompt, timeout_seconds),
                timeout=timeout_seconds,
            )
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, TimeoutError) as exc:
            if _is_quota_error(exc):
                cooldown_s = max(0.0, float(settings.llm_cooldown_seconds))
                _provider_cooldown_until[name] = time.monotonic() + cooldown_s
            continue

        headline, advisory, actions, structured_slots = llm_output
        if len(actions) < 3 or not all(a.strip() for a in actions[:3]):
            fallback_reason = "slot_verification_failed"
            continue

        is_valid, _ = verify_advisory_slots(
            headline,
            advisory,
            actions,
            fg,
            structured_slots=structured_slots,
        )
        if (
            not is_valid
            or not verify_regional_attribution(headline, advisory, actions, fg)
            or not verify_severity_consistency(headline, advisory, actions, fg)
        ):
            fallback_reason = "slot_verification_failed"
            continue

        rendered_advisory = advisory
        if fg.is_regional_estimate:
            deterministic_provenance = _provenance_sentence(fg, language)
            if deterministic_provenance not in rendered_advisory:
                rendered_advisory = f"{rendered_advisory} {deterministic_provenance}".strip()

        return AdvisoryResult(
            language=language,
            headline=headline,
            advisory=rendered_advisory,
            actions=actions,
            verified_slots=fg.verified_slots_dict(),
            generation_mode="llm_verified",
            fallback_reason=None,
        )

    return build_deterministic_advisory(
        fg,
        language,
        fallback_reason=fallback_reason,
    )
