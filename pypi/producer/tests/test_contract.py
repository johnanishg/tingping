"""The shared cross-language fixtures in tests/contract/ (PROTOCOL.md)."""

from __future__ import annotations

import contextlib
import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from tingping_producer import (
    OUTBOX_SCHEMA,
    BackoffConfig,
    OutboxQueue,
    TingPingProducer,
    backoff_delay,
    build_dispatch_body,
    classify_status,
    compute_signature,
    encode_ulid,
    parse_retry_after,
)

CONTRACT_DIR = Path(__file__).resolve().parents[3] / "tests" / "contract"


def load(name: str) -> Any:
    with (CONTRACT_DIR / name).open(encoding="utf-8") as f:
        return json.load(f)


HMAC = load("hmac_vectors.json")
ULIDS = load("ulid_vectors.json")
BACKOFF = load("backoff_vectors.json")
PRODUCER = load("producer_cases.json")
RETRY = load("retry_classification.json")
SCHEMA = load("outbox_schema.json")


@pytest.mark.parametrize("case", HMAC, ids=[c["name"] for c in HMAC])
def test_hmac_vectors(case: dict[str, Any]) -> None:
    assert f"{case['timestamp']}.{case['body']}" == case["signing_string"]
    assert compute_signature(case["secret"], case["timestamp"], case["body"]) == case["signature"]
    assert compute_signature(case["secret"], case["timestamp"], case["body"].encode()) == case["signature"]


@pytest.mark.parametrize("case", ULIDS, ids=[c["ulid"] for c in ULIDS])
def test_ulid_vectors(case: dict[str, Any]) -> None:
    assert encode_ulid(case["time_ms"], bytes.fromhex(case["random_hex"])) == case["ulid"]


@pytest.mark.parametrize("case", BACKOFF["cases"], ids=lambda c: f"{c['config']}-{c['attempt']}-{c['r']}")
def test_backoff_vectors(case: dict[str, Any]) -> None:
    config = BackoffConfig(**BACKOFF["configs"][case["config"]])
    assert backoff_delay(case["attempt"], config, case["r"]) == case["delay_ms"]


def test_default_backoff_is_the_producer_config() -> None:
    assert BackoffConfig() == BackoffConfig(**BACKOFF["configs"]["producer"])


@pytest.mark.parametrize("case", PRODUCER["cases"], ids=[c["name"] for c in PRODUCER["cases"]])
def test_send_input_to_dispatch_body(case: dict[str, Any], tmp_path: Path) -> None:
    if case.get("error"):
        with pytest.raises(ValueError):
            build_dispatch_body(lambda: "evt_generated", **case["input"])
        return
    assert build_dispatch_body(lambda: "evt_generated", **case["input"]) == case["body"]

    # The same body lands in the outbox through send().
    producer = TingPingProducer(
        "http://127.0.0.1:9/dispatch", "k", "s", sqlite_path=str(tmp_path / "o.db"), auto_start=False
    )
    try:
        event_id = producer.send(**case["input"])
        reader = OutboxQueue(str(tmp_path / "o.db"))
        row = reader.find(event_id)
        reader.close()
        assert row is not None and json.loads(row.body) == case["body"]
    finally:
        producer.close()


@pytest.mark.parametrize("case", RETRY["cases"], ids=lambda c: str(c["status"]))
def test_retry_classification(case: dict[str, Any]) -> None:
    assert classify_status(case["status"]) == case["action"]


@pytest.mark.parametrize("case", RETRY["retry_after"], ids=lambda c: repr(c["header"]))
def test_retry_after(case: dict[str, Any]) -> None:
    assert parse_retry_after(case["header"], case["now_ms"]) == case["ms"]


def test_outbox_schema(tmp_path: Path) -> None:
    queue = OutboxQueue(str(tmp_path / "outbox.db"))
    db = queue.connection
    columns = [
        {"name": name, "type": type_, "notnull": notnull, "dflt_value": default, "pk": pk}
        for _cid, name, type_, notnull, default, pk in db.execute(f"PRAGMA table_info({SCHEMA['table']})")
    ]
    assert columns == SCHEMA["columns"]
    indexes = sorted(row[1] for row in db.execute(f"PRAGMA index_list({SCHEMA['table']})") if row[3] == "c")
    assert indexes == SCHEMA["indexes"]
    queue.close()


def test_outbox_schema_matches_the_npm_definition() -> None:
    """Both producers carry the same DDL text, so either can open the other's file."""
    source = (CONTRACT_DIR.parent.parent / "npm" / "producer" / "src" / "queue.ts").read_text(encoding="utf-8")
    for statement in filter(None, (s.strip() for s in OUTBOX_SCHEMA.split(";"))):
        for line in statement.splitlines():
            assert line.strip() in source, line


def test_an_existing_outbox_is_reopened_unchanged(tmp_path: Path) -> None:
    path = str(tmp_path / "outbox.db")
    first = OutboxQueue(path)
    first.enqueue("evt_1", "{}", 1)
    first.close()
    again = OutboxQueue(path)
    assert again.pending_count() == 1
    with contextlib.closing(sqlite3.connect(path)) as db:
        assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    again.close()
