"""Loads the shared cross-language fixtures in tests/contract/ and expands their macros.

Mirrors npm/test-utils/contract.ts:

    {"$repeat": [s, n]}         -> s repeated n times
    {"$pad_to_bytes": [s, n]}   -> s followed by spaces up to n UTF-8 bytes
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

CONTRACT_DIR = Path(__file__).resolve().parents[3] / "tests" / "contract"


def expand_macros(value: Any) -> Any:
    if isinstance(value, list):
        return [expand_macros(v) for v in value]
    if isinstance(value, dict):
        if list(value) == ["$repeat"]:
            text, count = value["$repeat"]
            return text * count
        if list(value) == ["$pad_to_bytes"]:
            text, size = value["$pad_to_bytes"]
            padding = size - len(text.encode("utf-8"))
            if padding < 0:
                raise ValueError("$pad_to_bytes text is already longer than the target")
            return text + " " * padding
        return {k: expand_macros(v) for k, v in value.items()}
    return value


def load_contract(name: str) -> Any:
    with (CONTRACT_DIR / name).open(encoding="utf-8") as f:
        return expand_macros(json.load(f))


def scenario_events(events: Any) -> list[dict[str, Any]]:
    """Expands the ``$burst`` macro of collapse_scenarios.json."""
    if isinstance(events, list):
        return events
    burst = events["$burst"]
    return [
        {
            "at_ms": i * burst["every_ms"],
            "id": f"{burst['id_prefix']}{i + 1}",
            "title": f"{burst['title_prefix']}{i + 1}",
            "collapse_key": burst.get("collapse_key"),
            "collapse_window_ms": burst.get("collapse_window_ms"),
            "target": burst["target"],
        }
        for i in range(burst["count"])
    ]


def scenario_dispatch(event: dict[str, Any]) -> dict[str, Any]:
    options = {k: event[k] for k in ("collapse_key", "collapse_window_ms", "priority") if event.get(k) is not None}
    return {"id": event["id"], "target": event["target"], "notification": {"title": event["title"]}, "options": options}


def ids(cases: list[dict[str, Any]], key: str = "name") -> list[str]:
    return [str(c[key]) for c in cases]
