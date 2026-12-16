from __future__ import annotations

import pytest

from app import db
from app.config import settings


def test_unsupported_database_url_raises_value_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "database_url", "postgresql://localhost/brisa")
    with pytest.raises(ValueError, match="Unsupported database_url"):
        db.get_connection()


def test_empty_sqlite_database_url_raises_value_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "database_url", "sqlite:///")
    with pytest.raises(ValueError, match="SQLite path"):
        db.get_connection()


def test_in_memory_sqlite_preserves_state_across_sessions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "database_url", "sqlite:///:memory:")
    db.init_db()

    with db.db_session() as conn:
        conn.execute(
            """
            INSERT INTO firms_hotspot_cache (
                cache_key, lat, lon, payload_json, fetched_at
            )
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                payload_json = excluded.payload_json,
                fetched_at = excluded.fetched_at
            """,
            ("memory-test", 12.97, 77.59, "[]", "2026-12-16T00:00:00+00:00"),
        )

    with db.db_session() as conn:
        row = conn.execute(
            "SELECT payload_json FROM firms_hotspot_cache WHERE cache_key = ?",
            ("memory-test",),
        ).fetchone()

    assert row is not None
    assert row["payload_json"] == "[]"
