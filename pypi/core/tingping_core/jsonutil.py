"""JSON helpers with JavaScript-identical behaviour.

Push payloads are size-limited (PROTOCOL.md §7.3), so the Python server must
produce byte-for-byte the same lengths as ``JSON.stringify``. :func:`dumps`
therefore renders numbers like ECMAScript ``Number::toString`` (``1.0`` → ``1``,
``1e-7`` → ``1e-7``), escapes lone surrogates, and emits compact separators.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from typing import Any

from .errors import TingPingError

_SURROGATE = re.compile("[\ud800-\udfff]")
_MAX_SAFE_INTEGER = 2**53 - 1


def js_number(value: float) -> str:
    """Formats a float exactly like ECMAScript ``Number.prototype.toString()``."""
    if not math.isfinite(value):
        return "null"  # JSON.stringify(Infinity) and JSON.stringify(NaN) both give null
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    text = repr(abs(value))  # shortest round-trip digits, like ECMAScript
    mantissa, _, exp_text = text.partition("e")
    exponent = int(exp_text) if exp_text else 0
    int_part, _, frac_part = mantissa.partition(".")
    full = int_part + frac_part
    stripped = full.lstrip("0")
    leading = len(full) - len(stripped)
    digits = stripped.rstrip("0") or "0"
    k = len(digits)
    n = len(int_part) - leading + exponent
    if k <= n <= 21:
        out = digits + "0" * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        out = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        exp_sign = "+" if e >= 0 else "-"
        head = digits if k == 1 else digits[0] + "." + digits[1:]
        out = f"{head}e{exp_sign}{abs(e)}"
    return sign + out


def _string(value: str) -> str:
    encoded = json.dumps(value, ensure_ascii=False)
    if _SURROGATE.search(encoded) is None:
        return encoded
    return _SURROGATE.sub(lambda m: f"\\u{ord(m.group()):04x}", encoded)


def _encode(value: Any, out: list[str]) -> None:
    if value is None:
        out.append("null")
    elif value is True:
        out.append("true")
    elif value is False:
        out.append("false")
    elif isinstance(value, str):
        out.append(_string(value))
    elif isinstance(value, int):
        out.append(str(value) if abs(value) <= _MAX_SAFE_INTEGER else js_number(float(value)))
    elif isinstance(value, float):
        out.append(js_number(value))
    elif isinstance(value, Mapping):
        out.append("{")
        first = True
        for key, item in value.items():
            if not first:
                out.append(",")
            first = False
            out.append(_string(str(key)))
            out.append(":")
            _encode(item, out)
        out.append("}")
    elif isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        out.append("[")
        for index, item in enumerate(value):
            if index:
                out.append(",")
            _encode(item, out)
        out.append("]")
    else:
        raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def dumps(value: Any) -> str:
    """Serializes like ``JSON.stringify(value)``."""
    out: list[str] = []
    _encode(value, out)
    return "".join(out)


def byte_length(text: str) -> int:
    return len(text.encode("utf-8", "surrogatepass"))


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def loads(text: str) -> Any:
    """Parses strictly like ``JSON.parse``: NaN and Infinity literals are rejected."""
    return json.loads(text, parse_constant=_reject_constant)


def parse_json_body(raw: bytes) -> Any:
    """Decodes and parses a raw JSON body, mapping failures to INVALID_JSON."""
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise TingPingError(400, "INVALID_JSON", "body is not valid UTF-8") from None
    try:
        return loads(text)
    except (ValueError, RecursionError):
        raise TingPingError(400, "INVALID_JSON", "body is not valid JSON") from None
