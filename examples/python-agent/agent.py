"""A desktop/edge agent that turns local events into push notifications.

It is modelled on an accounting sync agent: vouchers appear as JSON files in an inbox
folder (dropped there by the desktop software), and each one becomes a notification
for the company's users. The producer writes every event to a local SQLite outbox
first, so nothing is lost while the laptop is offline or the server is down.

    python agent.py send --user alice --title "Hello" --body "From the agent"
    python agent.py watch ./inbox --tenant comp_99
    python agent.py status
    python agent.py retry-dead

Credentials come from --api-key/--api-secret, the TINGPING_API_KEY/TINGPING_API_SECRET
environment variables, or the secrets.json written by the example servers
(--secrets ../python-server/data/secrets.json).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import sys
import threading
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from tingping_producer import OutboxRow, TingPingProducer

HERE = Path(__file__).resolve().parent
DEFAULT_ENDPOINT = "http://localhost:8000/tingping/dispatch"
DEFAULT_SECRETS = HERE.parent / "python-server" / "data" / "secrets.json"


def credentials(args: argparse.Namespace) -> tuple[str, str]:
    key = args.api_key or os.environ.get("TINGPING_API_KEY")
    secret = args.api_secret or os.environ.get("TINGPING_API_SECRET")
    if key and secret:
        return key, secret
    path = Path(args.secrets)
    if not path.exists():
        raise SystemExit(f"no credentials: pass --api-key/--api-secret, set TINGPING_API_*, or start a server ({path})")
    stored = json.loads(path.read_text(encoding="utf-8"))
    return key or stored["producer_api_key"], secret or stored["producer_secret"]


def make_producer(args: argparse.Namespace, *, auto_start: bool = True) -> TingPingProducer:
    key, secret = credentials(args)

    def dead(row: OutboxRow, reason: str) -> None:
        print(f"dead letter {row.event_id}: {reason}", file=sys.stderr)

    def retry(row: OutboxRow, reason: str, delay_ms: int) -> None:
        print(f"retrying {row.event_id} in {delay_ms} ms ({reason})", file=sys.stderr)

    return TingPingProducer(
        args.endpoint,
        key,
        secret,
        sqlite_path=args.outbox,
        auto_start=auto_start,
        on_delivered=lambda event_id: print(f"delivered {event_id}"),
        on_dead_letter=dead,
        on_retry=retry,
    )


def voucher_event(voucher: dict[str, Any], tenant_id: str) -> dict[str, Any]:
    """One voucher file → producer.send() keyword arguments."""
    number = str(voucher.get("number", "?"))
    kind = str(voucher.get("type", "Voucher"))
    party = voucher.get("party")
    amount = voucher.get("amount")
    details = [part for part in (party, f"₹{amount:,}" if isinstance(amount, (int, float)) else None) if part]
    return {
        "tenant_id": tenant_id,
        "title": f"New {kind}",
        "body": f"{kind} #{number}" + (f": {' · '.join(map(str, details))}" if details else "") + " synced",
        "data": {"route": f"/vouchers/{number}", "voucher": voucher},
        # A bulk import of 200 vouchers becomes one "200 updates" notification, not 200 buzzes.
        "collapse_key": f"{tenant_id}_sync",
        "collapse_window_ms": 3000,
    }


def process_inbox(inbox: Path, producer: TingPingProducer, tenant_id: str) -> int:
    """Sends every *.json voucher in ``inbox`` and moves it to inbox/processed. Returns the count."""
    processed = inbox / "processed"
    processed.mkdir(exist_ok=True)
    count = 0
    for path in sorted(inbox.glob("*.json")):
        try:
            voucher = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            print(f"skipping {path.name}: {error}", file=sys.stderr)
            shutil.move(str(path), str(processed / f"{path.name}.invalid"))
            continue
        event_id = producer.send(event_id=f"evt_voucher_{tenant_id}_{path.stem}", **voucher_event(voucher, tenant_id))
        shutil.move(str(path), str(processed / path.name))  # only after the event is safely in the outbox
        print(f"queued {path.name} as {event_id}")
        count += 1
    return count


def cmd_send(args: argparse.Namespace) -> int:
    producer = make_producer(args)
    data = json.loads(args.data) if args.data else None
    event_id = producer.send(
        user_id=args.user,
        tenant_id=args.tenant,
        topic=args.topic,
        title=args.title,
        body=args.body,
        click_action=args.click_action,
        data=data,
        priority=args.priority,
    )
    print(f"queued {event_id}")
    delivered = producer.flush(args.wait)
    producer.close()
    if not delivered:
        print("not delivered yet: it stays in the outbox and is sent by the next run", file=sys.stderr)
    return 0 if delivered else 1


def cmd_watch(args: argparse.Namespace) -> int:
    inbox = Path(args.inbox)
    inbox.mkdir(parents=True, exist_ok=True)
    producer = make_producer(args)
    stop = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    print(f"watching {inbox.resolve()} for *.json vouchers (Ctrl+C to stop)")
    while not stop.is_set():
        process_inbox(inbox, producer, args.tenant)
        stop.wait(args.interval)
    producer.close(flush_timeout=5)
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    producer = make_producer(args, auto_start=False)
    stats = producer.stats()
    print(f"pending: {stats.pending}  dead: {stats.dead}")
    for row in producer.dead_letters():
        print(f"  {row.event_id}  attempts={row.attempts}  {row.last_error}")
    producer.close()
    return 0


def cmd_retry_dead(args: argparse.Namespace) -> int:
    producer = make_producer(args)
    print(f"re-queued {producer.retry_dead_letters()} dead letters")
    delivered = producer.flush(args.wait)
    producer.close()
    return 0 if delivered else 1


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--endpoint", default=os.environ.get("TINGPING_ENDPOINT", DEFAULT_ENDPOINT))
    parser.add_argument("--api-key")
    parser.add_argument("--api-secret")
    parser.add_argument("--secrets", default=str(DEFAULT_SECRETS), help="secrets.json written by an example server")
    parser.add_argument("--outbox", default=str(HERE / "agent_outbox.db"))
    commands = parser.add_subparsers(dest="command", required=True)

    send = commands.add_parser("send", help="send one notification")
    send.add_argument("--user")
    send.add_argument("--tenant")
    send.add_argument("--topic")
    send.add_argument("--title")
    send.add_argument("--body")
    send.add_argument("--click-action")
    send.add_argument("--data", help='JSON object, e.g. \'{"route": "/inbox"}\'')
    send.add_argument("--priority", choices=["high", "normal"])
    send.add_argument("--wait", type=float, default=10, help="seconds to wait for delivery")
    send.set_defaults(handler=cmd_send)

    watch = commands.add_parser("watch", help="send a notification per voucher file dropped in a folder")
    watch.add_argument("inbox")
    watch.add_argument("--tenant", required=True)
    watch.add_argument("--interval", type=float, default=1.0)
    watch.set_defaults(handler=cmd_watch)

    status = commands.add_parser("status", help="show the outbox")
    status.set_defaults(handler=cmd_status)

    retry = commands.add_parser("retry-dead", help="re-queue dead letters")
    retry.add_argument("--wait", type=float, default=10)
    retry.set_defaults(handler=cmd_retry_dead)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return int(args.handler(args))
    except ValueError as error:  # invalid send() input
        print(f"error: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
