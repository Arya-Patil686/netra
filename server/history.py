"""Scan history in SQLite — what turns a demo into a tool (P1 #10).

Local file, no sync, no account. The database lives under the project's
`.netra/` directory so wiping state is `rm -rf .netra`.
"""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

_SCHEMA = """
CREATE TABLE IF NOT EXISTS scans (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at  REAL    NOT NULL,
    mode        TEXT    NOT NULL,
    title       TEXT    NOT NULL,
    subtitle    TEXT    NOT NULL DEFAULT '',
    engine      TEXT    NOT NULL DEFAULT '',
    confidence  TEXT    NOT NULL DEFAULT '',
    severity    TEXT    NOT NULL DEFAULT '',
    payload     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS scans_created_at ON scans (created_at DESC);
"""


class History:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as connection:
            connection.executescript(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        # check_same_thread=False because ThreadingHTTPServer hands each request
        # to a different thread; every call here opens and closes its own
        # connection, so there is no cross-thread sharing of a live cursor.
        connection = sqlite3.connect(self.path, check_same_thread=False, timeout=5.0)
        connection.row_factory = sqlite3.Row
        return connection

    def add(self, mode: str, title: str, payload: dict, subtitle: str = "",
            engine: str = "", confidence: str = "", severity: str = "") -> dict:
        created = time.time()
        with self._connect() as connection:
            cursor = connection.execute(
                "INSERT INTO scans (created_at, mode, title, subtitle, engine, confidence, severity, payload)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (created, mode, title[:200], subtitle[:300], engine, confidence, severity,
                 json.dumps(payload, ensure_ascii=False)),
            )
            scan_id = cursor.lastrowid
        return self.get(scan_id)

    def get(self, scan_id: int) -> dict | None:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM scans WHERE id = ?", (scan_id,)).fetchone()
        return _row_to_dict(row) if row else None

    def list(self, limit: int = 50, mode: str | None = None) -> list[dict]:
        query = "SELECT * FROM scans"
        params: list = []
        if mode:
            query += " WHERE mode = ?"
            params.append(mode)
        query += " ORDER BY created_at DESC LIMIT ?"
        params.append(max(1, min(limit, 500)))
        with self._connect() as connection:
            rows = connection.execute(query, params).fetchall()
        return [_row_to_dict(row) for row in rows]

    def delete(self, scan_id: int) -> bool:
        with self._connect() as connection:
            cursor = connection.execute("DELETE FROM scans WHERE id = ?", (scan_id,))
        return cursor.rowcount > 0

    def clear(self) -> int:
        with self._connect() as connection:
            cursor = connection.execute("DELETE FROM scans")
        return cursor.rowcount

    def stats(self) -> dict:
        with self._connect() as connection:
            total = connection.execute("SELECT COUNT(*) AS n FROM scans").fetchone()["n"]
            by_mode = {
                row["mode"]: row["n"]
                for row in connection.execute("SELECT mode, COUNT(*) AS n FROM scans GROUP BY mode")
            }
        return {"total": total, "by_mode": by_mode}


def _row_to_dict(row: sqlite3.Row) -> dict:
    data = dict(row)
    try:
        data["payload"] = json.loads(data["payload"])
    except ValueError:
        data["payload"] = {}
    return data
