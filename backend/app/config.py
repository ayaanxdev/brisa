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
    cors_origins: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:4173,http://127.0.0.1:4173"
    )
    trust_proxy_headers: bool = True
    trusted_proxy_hops: int = 1
    advisory_rate_limit_requests: int = 20
    advisory_rate_limit_window_seconds: int = 60
    rate_limit_max_tracked_ips: int = 4096
    llm_cooldown_seconds: float = 300.0
    llm_hourly_max_calls: int = 60
    max_post_body_bytes: int = 32 * 1024

    @property
    def cors_origin_list(self) -> list[str]:
        raw = self.cors_origins.strip()
        if not raw:
            return []
        if raw.startswith("["):
            import json

            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    return [str(item).strip() for item in parsed if str(item).strip()]
            except ValueError:
                pass
        return [item.strip() for item in raw.split(",") if item.strip()]

    @field_validator("claimguard_timeout_seconds")
    @classmethod
    def _validate_claimguard_timeout(cls, value: float) -> float:
        if not math.isfinite(value) or value <= 0.0:
            raise ValueError("claimguard_timeout_seconds must be finite and > 0")
        return value


settings = Settings()
