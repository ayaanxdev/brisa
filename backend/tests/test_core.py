from app.core.aqi import compute_dual_aqi, compute_us_epa_pm25_aqi, estimate_grap_stage
from app.core.fusion import StationReading, fuse_station_readings


def test_us_epa_2024_breakpoints() -> None:
    aqi, cat = compute_us_epa_pm25_aqi(5.0)
    assert cat == "Good"
    assert aqi is not None
    assert 0 <= aqi <= 50

    aqi_mod, cat_mod = compute_us_epa_pm25_aqi(20.0)
    assert cat_mod == "Moderate"
    assert aqi_mod is not None
    assert 51 <= aqi_mod <= 100

    aqi_haz, cat_haz = compute_us_epa_pm25_aqi(300.0)
    assert cat_haz == "Hazardous"
    assert aqi_haz is not None
    assert aqi_haz > 300

    assert compute_us_epa_pm25_aqi(325.4) == (500, "Hazardous")
    assert compute_us_epa_pm25_aqi(400.0) == (500, "Hazardous")
    # Truncation to 1 decimal place keeps 9.09 in Good (<= 9.0) and 35.49 in Moderate (<= 35.4)
    assert compute_us_epa_pm25_aqi(9.09) == (50, "Good")
    assert compute_us_epa_pm25_aqi(35.49) == (100, "Moderate")


def test_india_naqi_and_grap_estimate() -> None:
    res = compute_dual_aqi(
        pm25=180.0,
        pm10=290.0,
        no2=55.0,
        o3=40.0,
        so2=15.0,
        co_mg_m3=1.2,
    )
    assert res.india_official_compliant is False
    assert res.india_prominent_pollutant == "PM2.5"
    assert res.india_naqi is not None
    assert 301 <= res.india_naqi <= 400
    assert res.estimated_grap_stage == "Stage II (Very Poor)"
    assert res.us_epa_aqi is not None
    assert res.us_epa_aqi > 200

    verified = compute_dual_aqi(
        pm25=180.0,
        pm10=290.0,
        no2=55.0,
        averaging_period_verified=True,
        data_coverage_verified=True,
    )
    assert verified.india_official_compliant is True


def test_staleness_and_spike_rejection() -> None:
    # Target in Bengaluru (12.9716, 77.5946)
    readings = [
        StationReading("s1", "Station A", 12.98, 77.59, pm25_ug_m3=18.0, age_hours=0.5),
        StationReading("s2", "Station B", 12.96, 77.60, pm25_ug_m3=22.0, age_hours=1.0),
        StationReading("s3", "Station C", 12.97, 77.58, pm25_ug_m3=20.0, age_hours=0.2),
        # Glitchy high reading (>3x median 20 and >25 above median)
        StationReading(
            "s4", "Glitch Sensor", 12.975, 77.595, pm25_ug_m3=240.0, age_hours=0.4
        ),
        # Stale reading (>6h)
        StationReading(
            "s5", "Old Sensor", 12.972, 77.592, pm25_ug_m3=15.0, age_hours=7.5
        ),
    ]
    out = fuse_station_readings(
        target_lat=12.9716,
        target_lon=77.5946,
        readings=readings,
        wind_from_deg=270.0,
        wind_speed_ms=3.5,
    )
    assert out.source_type == "live_fused"
    assert len(out.excluded_stations) == 1
    assert out.excluded_stations[0].station_id == "s5"
    assert out.excluded_stations[0].lat == 12.972
    assert out.excluded_stations[0].lon == 77.592
    assert len(out.spike_rejections) == 1
    assert out.spike_rejections[0].station_id == "s4"
    assert out.spike_rejections[0].lat == 12.975
    assert out.spike_rejections[0].lon == 77.595
    assert all("lat" in row and "lon" in row for row in out.used_stations)
    assert out.fused_pm25 is not None
    assert 15.0 <= out.fused_pm25 <= 26.0
    assert estimate_grap_stage(50) == "None"


def test_upwind_station_gets_higher_weight() -> None:
    # Wind blowing FROM West (270 deg) -> Eastward.
    # Station West (lon 77.50) is upwind of target (lon 77.59);
    # Station East (lon 77.68) is downwind.
    s_west = StationReading(
        "w", "West Station", 12.9716, 77.50, pm25_ug_m3=80.0, age_hours=0.2
    )
    s_east = StationReading(
        "e", "East Station", 12.9716, 77.68, pm25_ug_m3=20.0, age_hours=0.2
    )

    out = fuse_station_readings(
        target_lat=12.9716,
        target_lon=77.5946,
        readings=[s_west, s_east],
        wind_from_deg=270.0,
        wind_speed_ms=5.0,
    )
    by_id = {row["station_id"]: row for row in out.used_stations}
    assert float(by_id["w"]["weight_share"]) > float(by_id["e"]["weight_share"])
