from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class OpenMeteoSnapshotRecord:
    cache_key: str
    lat: float
    lon: float
    payload_json: str
    fetched_at: str
