"""The agent's voucher pipeline, against a scripted transport and against the example server."""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path

import pytest
from agent import main, process_inbox, voucher_event
from tingping_producer import HttpResponse, TingPingProducer


class Recorder:
    def __init__(self) -> None:
        self.bodies: list[dict[str, object]] = []

    def __call__(self, url: str, headers: Mapping[str, str], body: bytes, timeout: float) -> HttpResponse:
        self.bodies.append(json.loads(body))
        return HttpResponse(202, {}, '{"status":"accepted"}')


def test_voucher_event_shape() -> None:
    event = voucher_event({"number": "1042", "type": "Sales Invoice", "party": "Acme", "amount": 45000}, "comp_99")
    assert event["title"] == "New Sales Invoice"
    assert event["body"] == "Sales Invoice #1042: Acme · ₹45,000 synced"
    assert event["collapse_key"] == "comp_99_sync"
    assert event["data"]["route"] == "/vouchers/1042"


def test_inbox_files_are_queued_once_and_moved(tmp_path: Path) -> None:
    inbox = tmp_path / "inbox"
    inbox.mkdir()
    (inbox / "1042.json").write_text(json.dumps({"number": "1042", "type": "Receipt"}), encoding="utf-8")
    (inbox / "1043.json").write_text(json.dumps({"number": "1043", "type": "Receipt"}), encoding="utf-8")
    (inbox / "broken.json").write_text("{not json", encoding="utf-8")
    transport = Recorder()
    producer = TingPingProducer("http://x/dispatch", "k", "s", sqlite_path=str(tmp_path / "o.db"), transport=transport)
    assert process_inbox(inbox, producer, "comp_99") == 2
    assert process_inbox(inbox, producer, "comp_99") == 0
    assert producer.flush(5)
    producer.close()
    assert [b["id"] for b in transport.bodies] == ["evt_voucher_comp_99_1042", "evt_voucher_comp_99_1043"]
    assert sorted(p.name for p in (inbox / "processed").iterdir()) == ["1042.json", "1043.json", "broken.json.invalid"]


def test_send_command_reports_undelivered_events(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    secrets = tmp_path / "secrets.json"
    secrets.write_text(json.dumps({"producer_api_key": "tp_example", "producer_secret": "x"}), encoding="utf-8")
    argv = [
        "--endpoint=http://127.0.0.1:9/tingping/dispatch",  # nothing listens on the discard port
        f"--secrets={secrets}",
        f"--outbox={tmp_path / 'o.db'}",
    ]
    assert main([*argv, "send", "--user", "alice", "--title", "Hi", "--wait", "0.3"]) == 1
    assert main([*argv, "send", "--title", "no audience"]) == 2
    assert main([*argv, "status"]) == 0
    out = capsys.readouterr().out
    assert "pending: 1  dead: 0" in out
