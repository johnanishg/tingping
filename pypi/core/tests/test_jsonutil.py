from __future__ import annotations

import json
import random
import shutil
import struct
import subprocess

import pytest

from tingping_core import TingPingError, dumps, js_number, parse_json_body

KNOWN = [
    (0.0, "0"),
    (-0.0, "0"),
    (1.0, "1"),
    (-5.0, "-5"),
    (0.1, "0.1"),
    (123.456, "123.456"),
    (1e21, "1e+21"),
    (1e20, "100000000000000000000"),
    (1.5e-7, "1.5e-7"),
    (1e-7, "1e-7"),
    (1e-6, "0.000001"),
    (0.00001, "0.00001"),
    (1.7976931348623157e308, "1.7976931348623157e+308"),
    (5e-324, "5e-324"),
    (123456789012345680000.0, "123456789012345680000"),
    (2.5e25, "2.5e+25"),
    (float("inf"), "null"),
    (float("nan"), "null"),
]


@pytest.mark.parametrize(("value", "expected"), KNOWN)
def test_js_number_known(value: float, expected: str) -> None:
    assert js_number(value) == expected


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_js_number_matches_node_for_random_doubles() -> None:
    rng = random.Random(1234)
    values = [rng.uniform(-1e6, 1e6) for _ in range(300)]
    values += [struct.unpack("<d", rng.getrandbits(64).to_bytes(8, "little"))[0] for _ in range(700)]
    values += [10.0**e for e in range(-30, 30)] + [1.5 * 10.0**e for e in range(-30, 30)]
    values = [v for v in values if v == v and abs(v) != float("inf")]
    script = "const xs = JSON.parse(require('fs').readFileSync(0, 'utf8')); console.log(JSON.stringify(xs.map(String)))"
    out = subprocess.run(["node", "-e", script], input=json.dumps(values), capture_output=True, text=True, check=True)
    expected = json.loads(out.stdout)
    assert [js_number(v) for v in values] == expected


def test_dumps_matches_json_stringify_shapes() -> None:
    backslash = chr(92)
    text = 'q"' + backslash + "\n\t" + chr(1) + chr(0x2028) + "é" + chr(0x1F600)
    value = {"a": [1, 2.0, 2.5, None, True, False], "s": text, "n": {}, "l": []}
    escaped = "q" + backslash + '"' + backslash * 2 + backslash + "n" + backslash + "t" + backslash + "u0001"
    escaped += chr(0x2028) + "é" + chr(0x1F600)
    assert dumps(value) == '{"a":[1,2,2.5,null,true,false],"s":"' + escaped + '","n":{},"l":[]}'


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_dumps_matches_node_json_stringify() -> None:
    text = 'q"' + chr(92) + "\n" + chr(0x7F) + chr(0xD800) + chr(0x2029) + chr(0x1F600)
    value = {"a": [1, 2.0, -0.0, 1e-7, 1e21, 2**60, 0.1], "s": text, "e": {"x": []}}
    script = "const v = JSON.parse(require('fs').readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify(v))"
    payload = json.dumps(value)  # ASCII-escaped, so the lone surrogate survives the pipe
    out = subprocess.run(["node", "-e", script], input=payload.encode(), capture_output=True, check=True)
    assert dumps(value) == out.stdout.decode("utf-8")


def test_dumps_escapes_lone_surrogates_like_well_formed_stringify() -> None:
    backslash = chr(92)
    assert dumps("a" + chr(0xD800) + "b") == '"a' + backslash + 'ud800b"'
    assert dumps({chr(0xDFFF): 1}) == '{"' + backslash + 'udfff":1}'


def test_dumps_rounds_unsafe_integers_like_javascript() -> None:
    assert dumps(2**53 - 1) == "9007199254740991"
    assert dumps(12345678901234567891) == "12345678901234567000"


def test_dumps_rejects_unknown_types() -> None:
    with pytest.raises(TypeError):
        dumps({"x": object()})


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (b"\xff", "UTF-8"),
        (b"{", "JSON"),
        (b"NaN", "JSON"),
        (b'{"a": Infinity}', "JSON"),
        (b"\xef\xbb\xbf{}", "JSON"),
        (b"[" * 100_000, "JSON"),
    ],
)
def test_parse_json_body_rejects(raw: bytes, message: str) -> None:
    with pytest.raises(TingPingError) as info:
        parse_json_body(raw)
    assert info.value.code == "INVALID_JSON"
    assert message in info.value.message


def test_parse_json_body_accepts_json() -> None:
    assert parse_json_body('{"a":[1,"é"]}'.encode()) == {"a": [1, "é"]}
