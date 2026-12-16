from __future__ import annotations

import sqlite3
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

from app.config import settings

_MEMORY_URI = "file:brisa_memory?mode=memory&cache=shared"
_memory_anchor: sqlite3.Connection | None = None


def _resolve_sqlite_path() -> str:
    url = settings.database_url
    if not url.startswith("sqlite:///"):
        raise ValueError(
            f"Unsupported database_url scheme: {url!r}; only sqlite:/// is supported"
        )
    raw_path = url.removeprefix("sqlite:///")
    if not raw_path:
        raise ValueError("database_url must specify a SQLite path or :memory:")
    if raw_path == ":memory:":
        return _MEMORY_URI
    path = Path(raw_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    return str(path)


def get_connection() -> sqlite3.Connection:
    global _memory_anchor
    target = _resolve_sqlite_path()
    use_uri = target == _MEMORY_URI
    if use_uri and _memory_anchor is None:
        # Keep an anchor connection open so SQLite preserves the shared :memory: DB across sessions.
        _memory_anchor = sqlite3.connect(
            target,
            uri=True,
            timeout=15.0,
            check_same_thread=False,
        )
    conn = sqlite3.connect(
        target,
        uri=use_uri,
        timeout=15.0,
        check_same_thread=False,
    )
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


def init_db() -> None:
    conn = get_connection()
    try:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS open_meteo_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                cache_key TEXT NOT NULL UNIQUE,
                lat REAL NOT NULL,
                lon REAL NOT NULL,
                payload_json TEXT NOT NULL,
                fetched_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_om_fetched_at "
            "ON open_meteo_snapshots(fetched_at);"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS openaq_station_cache (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                cache_key TEXT NOT NULL UNIQUE,
                lat REAL NOT NULL,
                lon REAL NOT NULL,
                payload_json TEXT NOT NULL,
                fetched_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_openaq_fetched_at "
            "ON openaq_station_cache(fetched_at);"
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS firms_hotspot_cache (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                cache_key TEXT NOT NULL UNIQUE,
                lat REAL NOT NULL,
                lon REAL NOT NULL,
                payload_json TEXT NOT NULL,
                fetched_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_firms_fetched_at "
            "ON firms_hotspot_cache(fetched_at);"
        )
        conn.commit()
    finally:
        conn.close()


@contextmanager
def db_session() -> Generator[sqlite3.Connection]:
    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
