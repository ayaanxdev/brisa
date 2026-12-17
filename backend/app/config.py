from __future__ import annotations

import math
from pathlib import Path

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_REPO_ROOT = Path(__file__).resolve().parents[2]

APP_NAME = "Brisa"
APP_TAGLINE = "Spatial Air Quality & Plume Provenance"
APP_DOMAIN = "brisa.example"
APP_SERVICE_SLUG = "brisa-backend"
ADVISORY_ENGINE_NAME = "Verified Multilingual Advisory Engine"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(_REPO_ROOT / ".env"),
        extra="ignore",
    )

    openaq_api_key: str = ""
    nasa_firms_map_key: str = ""
    gemini_api_key: str = ""
    nvidia_api_key: str = ""
    claimguard_timeout_seconds: float = 8.0
    database_url: str = f"sqlite:///{(_REPO_ROOT / 'data' / 'brisa.db').as_posix()}"
    refresh_interval_minutes: int = 20
    stale_station_max_hours: float = 6.0

    @field_validator("claimguard_timeout_seconds")
    @classmethod
    def _validate_claimguard_timeout(cls, value: float) -> float:
        if not math.isfinite(value) or value <= 0.0:
            raise ValueError("claimguard_timeout_seconds must be finite and > 0")
        return value


settings = Settings()
