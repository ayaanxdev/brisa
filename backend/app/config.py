from __future__ import annotations

from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

_REPO_ROOT = Path(__file__).resolve().parents[2]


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


settings = Settings()
