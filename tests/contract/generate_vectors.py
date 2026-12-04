"""Regenerate the cryptographic contract vectors in this directory.

This script is a *reference implementation* that is deliberately independent of
both SDKs: it only uses the Python standard library and ``cryptography``. The
vectors it writes are consumed by the npm (vitest) and PyPI (pytest) suites, so
both SDKs are checked against the same independently computed answers.

Run from the repository root:

    python tests/contract/generate_vectors.py

The inputs below are fixed, so the output is deterministic. Never hand-edit the
generated JSON files; change the inputs here and regenerate instead.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

HERE = Path(__file__).resolve().parent
CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def write(name: str, payload: Any) -> None:
    path = HERE / name
    # newline="\n": the same bytes on every OS, so CI's "vectors are up to date" diff is meaningful anywhere.
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    print(f"wrote {path.relative_to(HERE.parent.parent)}")


# --------------------------------------------------------------------------- HMAC

HMAC_INPUTS: list[dict[str, str]] = [
    {
        "name": "spec example body",
        "secret": "your_hmac_secret",
        "timestamp": "1735689600000",
        "body": '{"id":"evt_01J8X9Z2A4","target":{"user_id":"usr_101","tenant_id":null,"topic":null},'
        '"notification":{"title":"Payment Received","body":"Invoice #INV-2045 settled for ₹45,000"},'
        '"data":{"voucher_id":"INV-2045","amount":45000},"options":{"priority":"high"}}',
    },
    {"name": "empty body", "secret": "s3cr3t", "timestamp": "0", "body": ""},
    {
        "name": "unicode secret and emoji body",
        "secret": "clé-secrète-🔑",
        "timestamp": "1700000000123",
        "body": '{"title":"Нова фактура 🧾","amount":"₹1,23,456.78"}',
    },
    {
        "name": "whitespace and newlines are signed verbatim",
        "secret": "tp_secret_with_spaces ",
        "timestamp": "1735689600001",
        "body": '{\n  "id": "evt_1",\n  "target": { "tenant_id": "comp_99" }\n}\n',
    },
    {
        "name": "long secret (longer than the SHA-256 block size)",
        "secret": "k" * 200,
        "timestamp": "9999999999999999",
        "body": '{"id":"evt_long"}',
    },
]


def hmac_vectors() -> list[dict[str, str]]:
    out = []
    for case in HMAC_INPUTS:
        signing_string = f"{case['timestamp']}.{case['body']}"
        digest = hmac.new(case["secret"].encode("utf-8"), signing_string.encode("utf-8"), hashlib.sha256).hexdigest()
        out.append({**case, "signing_string": signing_string, "signature": digest})
    return out


# --------------------------------------------------------------------- encryption

ENCRYPTION_INPUTS = [
    {
        "name": "notification frame",
        "key": base64.b64encode(bytes(range(32))).decode("ascii"),
        "nonce_hex": "000102030405060708090a0b",
        "plaintext": '{"type":"NOTIFICATION","message_id":"msg_1","event_id":"evt_1","collapse_key":null,'
        '"collapsed_count":1,"notification":{"title":"Payment Received","body":"₹45,000",'
        '"icon":null,"click_action":null},"data":{},"timestamp":1735689600000}',
    },
    {
        "name": "empty plaintext",
        "key": base64.b64encode(b"\xff" * 32).decode("ascii"),
        "nonce_hex": "ffffffffffffffffffffffff",
        "plaintext": "",
    },
    {
        "name": "emoji plaintext",
        "key": base64.b64encode(hashlib.sha256(b"tingping").digest()).decode("ascii"),
        "nonce_hex": "a1b2c3d4e5f60718293a4b5c",
        "plaintext": "🔔 tingping ✓",
    },
]


def encryption_vectors() -> list[dict[str, str]]:
    out = []
    for case in ENCRYPTION_INPUTS:
        key = base64.b64decode(case["key"])
        nonce = bytes.fromhex(case["nonce_hex"])
        sealed = nonce + AESGCM(key).encrypt(nonce, case["plaintext"].encode("utf-8"), None)
        out.append({**case, "sealed": base64.b64encode(sealed).decode("ascii")})
    return out


# --------------------------------------------------------------------------- ULID


def crockford(value: int, length: int) -> str:
    chars = []
    for _ in range(length):
        chars.append(CROCKFORD[value & 0x1F])
        value >>= 5
    return "".join(reversed(chars))


ULID_INPUTS = [
    # Published example from the ULID specification's reference implementation.
    {"time_ms": 1469918176385, "random_hex": "d6fb30c5f9f3fe7480f4"},
    {"time_ms": 0, "random_hex": "00000000000000000000"},
    {"time_ms": 281474976710655, "random_hex": "ffffffffffffffffffff"},
    {"time_ms": 1735689600000, "random_hex": "0123456789abcdef0123"},
]


def ulid_vectors() -> list[dict[str, Any]]:
    out = []
    for case in ULID_INPUTS:
        rand = int(case["random_hex"], 16)
        out.append({**case, "ulid": crockford(int(case["time_ms"]), 10) + crockford(rand, 16)})
    return out


# ------------------------------------------------------------------------ backoff

BACKOFF_CONFIGS = {
    "producer": {"initial_ms": 1000, "multiplier": 2, "max_ms": 60000, "jitter": 0.2},
    "client": {"initial_ms": 1000, "multiplier": 2, "max_ms": 30000, "jitter": 0.2},
}


def backoff_delay(cfg: dict[str, float], attempt: int, r: float) -> int:
    base = min(cfg["max_ms"], cfg["initial_ms"] * cfg["multiplier"] ** (attempt - 1))
    return math.floor(min(cfg["max_ms"], base * (1 + cfg["jitter"] * (2 * r - 1))))


def backoff_vectors() -> dict[str, Any]:
    cases = []
    for config_name, cfg in BACKOFF_CONFIGS.items():
        for attempt in (1, 2, 3, 4, 5, 6, 7, 8, 30):
            for r in (0.0, 0.25, 0.5, 0.999999):
                cases.append(
                    {
                        "config": config_name,
                        "attempt": attempt,
                        "r": r,
                        "delay_ms": backoff_delay(cfg, attempt, r),
                    }
                )
    return {"configs": BACKOFF_CONFIGS, "cases": cases}


if __name__ == "__main__":
    vectors = ulid_vectors()
    assert vectors[0]["ulid"].startswith("01ARYZ6S41"), vectors[0]  # spec example timestamp
    write("hmac_vectors.json", hmac_vectors())
    write("encryption_vectors.json", encryption_vectors())
    write("ulid_vectors.json", vectors)
    write("backoff_vectors.json", backoff_vectors())
