"""Durable SQLite outbox (PROTOCOL.md §10), shared with the npm producer."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from typing import Literal

OUTBOX_SCHEMA = """
CREATE TABLE IF NOT EXISTS tingping_outbox (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id        TEXT    NOT NULL UNIQUE,
  body            TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'pending',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tingping_outbox_status_seq ON tingping_outbox (status, seq);
"""

_COLUMNS = "seq, event_id, body, status, attempts, next_attempt_at, last_error, created_at"

OutboxStatus = Literal["pending", "dead"]


@dataclass(frozen=True)
class OutboxRow:
    seq: int
    event_id: str
    body: str
    status: OutboxStatus
    attempts: int
    next_attempt_at: int
    last_error: str | None
    created_at: int


def _row(raw: tuple[int, str, str, str, int, int, str | None, int]) -> OutboxRow:
    seq, event_id, body, status, attempts, next_attempt_at, last_error, created_at = raw
    return OutboxRow(
        seq,
        event_id,
        body,
        "dead" if status == "dead" else "pending",
        attempts,
        next_attempt_at,
        last_error,
        created_at,
    )


class OutboxQueue:
    """Not thread-safe by itself; the producers serialize access with a lock."""

    def __init__(self, path: str) -> None:
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode = WAL")
        self._db.execute("PRAGMA synchronous = NORMAL")
        self._db.execute("PRAGMA busy_timeout = 5000")
        self._db.executescript(OUTBOX_SCHEMA)

    @property
    def connection(self) -> sqlite3.Connection:
        return self._db

    def enqueue(self, event_id: str, body: str, now: int) -> bool:
        """Persists an event. Returns False when the event id is already in the outbox."""
        cursor = self._db.execute(
            "INSERT OR IGNORE INTO tingping_outbox (event_id, body, status, attempts, next_attempt_at, created_at) "
            "VALUES (?, ?, 'pending', 0, ?, ?)",
            (event_id, body, now, now),
        )
        return cursor.rowcount > 0

    def head(self) -> OutboxRow | None:
        """The oldest pending row: the only one allowed to be sent (strict FIFO)."""
        raw = self._db.execute(
            f"SELECT {_COLUMNS} FROM tingping_outbox WHERE status = 'pending' ORDER BY seq LIMIT 1"
        ).fetchone()
        return None if raw is None else _row(raw)

    def find(self, event_id: str) -> OutboxRow | None:
        raw = self._db.execute(f"SELECT {_COLUMNS} FROM tingping_outbox WHERE event_id = ?", (event_id,)).fetchone()
        return None if raw is None else _row(raw)

    def mark_sent(self, seq: int) -> None:
        self._db.execute("DELETE FROM tingping_outbox WHERE seq = ?", (seq,))

    def mark_retry(self, seq: int, attempts: int, next_attempt_at: int, error: str) -> None:
        self._db.execute(
            "UPDATE tingping_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE seq = ?",
            (attempts, next_attempt_at, error, seq),
        )

    def mark_dead(self, seq: int, attempts: int, error: str) -> None:
        self._db.execute(
            "UPDATE tingping_outbox SET status = 'dead', attempts = ?, last_error = ? WHERE seq = ?",
            (attempts, error, seq),
        )

    def retry_now(self, now: int) -> None:
        """Makes every pending row eligible immediately."""
        self._db.execute(
            "UPDATE tingping_outbox SET next_attempt_at = ? WHERE status = 'pending' AND next_attempt_at > ?",
            (now, now),
        )

    def pending_count(self) -> int:
        return int(self._db.execute("SELECT COUNT(*) FROM tingping_outbox WHERE status = 'pending'").fetchone()[0])

    def dead_count(self) -> int:
        return int(self._db.execute("SELECT COUNT(*) FROM tingping_outbox WHERE status = 'dead'").fetchone()[0])

    def dead_letters(self, limit: int = 100) -> list[OutboxRow]:
        rows = self._db.execute(
            f"SELECT {_COLUMNS} FROM tingping_outbox WHERE status = 'dead' ORDER BY seq LIMIT ?", (limit,)
        ).fetchall()
        return [_row(r) for r in rows]

    def requeue_dead(self, now: int) -> int:
        """Moves dead letters back to the end of the queue. Returns how many."""
        dead = self.dead_letters(2**62)
        self._db.execute("BEGIN")
        try:
            for row in dead:
                self._db.execute("DELETE FROM tingping_outbox WHERE seq = ?", (row.seq,))
                self._db.execute(
                    "INSERT OR IGNORE INTO tingping_outbox (event_id, body, status, attempts, next_attempt_at, "
                    "created_at) VALUES (?, ?, 'pending', 0, ?, ?)",
                    (row.event_id, row.body, now, row.created_at),
                )
            self._db.execute("COMMIT")
        except BaseException:
            self._db.execute("ROLLBACK")
            raise
        return len(dead)

    def purge_dead(self) -> int:
        return self._db.execute("DELETE FROM tingping_outbox WHERE status = 'dead'").rowcount

    def close(self) -> None:
        self._db.close()
