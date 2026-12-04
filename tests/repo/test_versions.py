"""Version constants in the source match the package manifests they are released under."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from repo_layout import ROOT, read_package_json, read_pyproject

pytest.importorskip("tomllib")  # Python 3.11+; CI runs this suite on 3.14

# (source file, pattern capturing the version, manifest it must equal)
CONSTANTS = [
    ("pypi/core/tingping_core/__init__.py", r'^__version__ = "([^"]+)"$', "pypi/core"),
    ("pypi/producer/tingping_producer/__init__.py", r'^__version__ = "([^"]+)"$', "pypi/producer"),
    ("pypi/producer/tingping_producer/client.py", r'^PRODUCER_VERSION = "([^"]+)"$', "pypi/producer"),
    ("npm/producer/src/producer.ts", r"^export const PRODUCER_VERSION = '([^']+)';$", "npm/producer"),
]


def manifest_version(package: Path) -> str:
    if (package / "pyproject.toml").exists():
        version: str = read_pyproject(package)["project"]["version"]
    else:
        version = read_package_json(package)["version"]
    return version


@pytest.mark.parametrize(("source", "pattern", "package"), CONSTANTS, ids=[c[0] for c in CONSTANTS])
def test_version_constant_matches_manifest(source: str, pattern: str, package: str) -> None:
    found = re.findall(pattern, (ROOT / source).read_text("utf-8"), re.MULTILINE)
    assert len(found) == 1, f"expected one version constant in {source}"
    assert found[0] == manifest_version(ROOT / package)
