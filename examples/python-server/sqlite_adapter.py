"""A tingping storage adapter over SQLite, using only the standard library.

The same five methods map onto any database: swap the SQL for your Postgres or
MySQL client. Queries run in a worker thread so the event loop never blocks.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
from typing import Any

from tingping_core import DeviceRegistration, PushStorageAdapter

SCHEMA = """
CREATE TABLE IF NOT EXISTS push_devices (
  token          TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL,
  tenant_id      TEXT,
  platform       TEXT NOT NULL,
  subscription   TEXT,             -- Web Push subscription JSON, or NULL
  topics         TEXT NOT NULL,    -- JSON array of strings
  device_meta    TEXT NOT NULL,    -- JSON object
  encryption_key TEXT,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_devices_user ON push_devices (user_id);
CREATE INDEX IF NOT EXISTS push_devices_tenant ON push_devices (tenant_id);
"""

_COLUMNS = "token, user_id, tenant_id, platform, subscription, topics, device_meta, encryption_key, updated_at"


def _record(row: tuple[Any, ...]) -> DeviceRegistration:
    token, user_id, tenant_id, platform, subscription, topics, device_meta, encryption_key, updated_at = row
    return DeviceRegistration(
        user_id=user_id,
        tenant_id=tenant_id,
        platform=platform,
        token=token,
        subscription=json.loads(subscription) if subscription is not None else None,
        topics=json.loads(topics),
        device_meta=json.loads(device_meta),
        encryption_key=encryption_key,
        updated_at=updated_at,
    )


class SqliteStorageAdapter(PushStorageAdapter):
    def __init__(self, path: str) -> None:
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode = WAL")
        self._db.executescript(SCHEMA)
        self._lock = threading.Lock()

    def _run(self, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        with self._lock:
            return self._db.execute(sql, params).fetchall()

    async def _query(self, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
        return await asyncio.to_thread(self._run, sql, params)

    async def save_device(self, record: DeviceRegistration) -> None:
        await self._query(
            f"INSERT OR REPLACE INTO push_devices ({_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                record.token,
                record.user_id,
                record.tenant_id,
                record.platform,
                json.dumps(record.subscription) if record.subscription is not None else None,
                json.dumps(record.topics),
                json.dumps(record.device_meta),
                record.encryption_key,
                record.updated_at,
            ),
        )

    async def remove_device(self, token: str) -> None:
        await self._query("DELETE FROM push_devices WHERE token = ?", (token,))

    async def get_devices_by_user_id(self, user_id: str) -> list[DeviceRegistration]:
        rows = await self._query(f"SELECT {_COLUMNS} FROM push_devices WHERE user_id = ?", (user_id,))
        return [_record(r) for r in rows]

    async def get_devices_by_tenant_id(self, tenant_id: str) -> list[DeviceRegistration]:
        rows = await self._query(f"SELECT {_COLUMNS} FROM push_devices WHERE tenant_id = ?", (tenant_id,))
        return [_record(r) for r in rows]

    async def get_devices_by_topic(self, topic: str) -> list[DeviceRegistration]:
        rows = await self._query(
            f"SELECT {_COLUMNS} FROM push_devices "
            "WHERE EXISTS (SELECT 1 FROM json_each(push_devices.topics) WHERE json_each.value = ?)",
            (topic,),
        )
        return [_record(r) for r in rows]

    def close(self) -> None:
        with self._lock:
            self._db.close()
