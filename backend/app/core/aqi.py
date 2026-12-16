from __future__ import annotations

import math
from dataclasses import dataclass

# CPCB India NAQI breakpoints: (low_conc, high_conc, low_aqi, high_aqi)
_CPCB_PM25 = [
    (0.0, 30.0, 0, 50),
    (30.1, 60.0, 51, 100),
    (60.1, 90.0, 101, 200),
    (90.1, 120.0, 201, 300),
    (120.1, 250.0, 301, 400),
    (250.1, 500.0, 401, 500),
]

_CPCB_PM10 = [
    (0.0, 50.0, 0, 50),
    (50.1, 100.0, 51, 100),
    (100.1, 250.0, 101, 200),
    (250.1, 350.0, 201, 300),
    (350.1, 430.0, 301, 400),
    (430.1, 800.0, 401, 500),
]

_CPCB_NO2 = [
    (0.0, 40.0, 0, 50),
    (40.1, 80.0, 51, 100),
    (80.1, 180.0, 101, 200),
    (180.1, 280.0, 201, 300),
    (280.1, 400.0, 301, 400),
    (400.1, 1000.0, 401, 500),
]

_CPCB_O3 = [
    (0.0, 50.0, 0, 50),
    (50.1, 100.0, 51, 100),
    (100.1, 168.0, 101, 200),
    (168.1, 208.0, 201, 300),
    (208.1, 748.0, 301, 400),
    (748.1, 1000.0, 401, 500),
]

_CPCB_SO2 = [
    (0.0, 40.0, 0, 50),
    (40.1, 80.0, 51, 100),
    (80.1, 380.0, 101, 200),
    (380.1, 800.0, 201, 300),
    (800.1, 1600.0, 301, 400),
    (1600.1, 2000.0, 401, 500),
]

# CPCB CO in mg/m3 (8-hour)
_CPCB_CO = [
    (0.0, 1.0, 0, 50),
    (1.1, 2.0, 51, 100),
    (2.1, 10.0, 101, 200),
    (10.1, 17.0, 201, 300),
    (17.1, 34.0, 301, 400),
    (34.1, 50.0, 401, 500),
]

# US EPA 2024 revised PM2.5 breakpoints (ug/m3)
_US_EPA_PM25_2024 = [
    (0.0, 9.0, 0, 50),
    (9.1, 35.4, 51, 100),
    (35.5, 55.4, 101, 150),
    (55.5, 125.4, 151, 200),
    (125.5, 225.4, 201, 300),
    (225.5, 325.4, 301, 500),
]


@dataclass(frozen=True)
class DualAqiResult:
    india_naqi: int | None
    india_category: str | None
    india_prominent_pollutant: str | None
    india_official_compliant: bool
    estimated_grap_stage: str | None
    us_epa_aqi: int | None
    us_epa_category: str


def _interpolate(value: float, table: list[tuple[float, float, int, int]]) -> int:
    if value < 0:
        return 0
    for idx, (c_low, c_high, i_low, i_high) in enumerate(table):
        if c_low <= value <= c_high:
            if c_high == c_low:
                return i_high
            score = ((i_high - i_low) / (c_high - c_low)) * (value - c_low) + i_low
            return round(score)
        # Bridge the 0.1-unit step between adjacent published brackets so values like 30.05 don't clamp to 500.
        if idx + 1 < len(table):
            next_c_low, _, next_i_low, _ = table[idx + 1]
            if c_high < value < next_c_low:
                score = ((next_i_low - i_high) / (next_c_low - c_high)) * (
                    value - c_high
                ) + i_high
                return round(score)
    return 500


def compute_us_epa_pm25_aqi(pm25_ug_m3: float | None) -> tuple[int | None, str]:
    if pm25_ug_m3 is None or not math.isfinite(pm25_ug_m3):
        return None, "Unavailable"
    truncated = math.floor(pm25_ug_m3 * 10) / 10 if pm25_ug_m3 >= 0 else pm25_ug_m3
    if truncated > 325.4:
        # Readings above the EPA 2024 Hazardous upper bound (325.4 ug/m3) clamp to AQI 500.
        return 500, "Hazardous"
    aqi = _interpolate(truncated, _US_EPA_PM25_2024)
    if aqi <= 50:
        cat = "Good"
    elif aqi <= 100:
        cat = "Moderate"
    elif aqi <= 150:
        cat = "Unhealthy for Sensitive Groups"
    elif aqi <= 200:
        cat = "Unhealthy"
    elif aqi <= 300:
        cat = "Very Unhealthy"
    else:
        cat = "Hazardous"
    return aqi, cat


def _naqi_category(aqi: int) -> str:
    if aqi <= 50:
        return "Good"
    if aqi <= 100:
        return "Satisfactory"
    if aqi <= 200:
        return "Moderate"
    if aqi <= 300:
        return "Poor"
    if aqi <= 400:
        return "Very Poor"
    return "Severe"


def estimate_grap_stage(india_naqi: int | None) -> str | None:
    """Estimated GRAP stage based on CPCB NAQI (official NCR orders are city-wide)."""
    if india_naqi is None:
        return None
    if india_naqi > 450:
        return "Stage IV (Severe+)"
    if india_naqi > 400:
        return "Stage III (Severe)"
    if india_naqi > 300:
        return "Stage II (Very Poor)"
    if india_naqi > 200:
        return "Stage I (Poor)"
    return "None"


def compute_dual_aqi(
    *,
    pm25: float | None = None,
    pm10: float | None = None,
    no2: float | None = None,
    o3: float | None = None,
    so2: float | None = None,
    co_mg_m3: float | None = None,
    averaging_period_verified: bool = False,
    data_coverage_verified: bool = False,
) -> DualAqiResult:
    us_aqi, us_cat = compute_us_epa_pm25_aqi(pm25)

    sub_indices: dict[str, int] = {}
    if pm25 is not None:
        sub_indices["PM2.5"] = _interpolate(pm25, _CPCB_PM25)
    if pm10 is not None:
        sub_indices["PM10"] = _interpolate(pm10, _CPCB_PM10)
    if no2 is not None:
        sub_indices["NO2"] = _interpolate(no2, _CPCB_NO2)
    if o3 is not None:
        sub_indices["O3"] = _interpolate(o3, _CPCB_O3)
    if so2 is not None:
        sub_indices["SO2"] = _interpolate(so2, _CPCB_SO2)
    if co_mg_m3 is not None:
        sub_indices["CO"] = _interpolate(co_mg_m3, _CPCB_CO)

    has_particulate = ("PM2.5" in sub_indices) or ("PM10" in sub_indices)
    compliant = (
        has_particulate
        and len(sub_indices) >= 3
        and averaging_period_verified
        and data_coverage_verified
    )

    if not sub_indices:
        return DualAqiResult(
            india_naqi=None,
            india_category=None,
            india_prominent_pollutant=None,
            india_official_compliant=False,
            estimated_grap_stage=None,
            us_epa_aqi=us_aqi,
            us_epa_category=us_cat,
        )

    top_pollutant, top_aqi = max(sub_indices.items(), key=lambda item: item[1])
    return DualAqiResult(
        india_naqi=top_aqi,
        india_category=_naqi_category(top_aqi),
        india_prominent_pollutant=top_pollutant,
        india_official_compliant=compliant,
        estimated_grap_stage=estimate_grap_stage(top_aqi),
        us_epa_aqi=us_aqi,
        us_epa_category=us_cat,
    )
