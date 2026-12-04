"""Every published package ships the root Apache-2.0 LICENSE and NOTICE and declares them in its metadata.

Packages are discovered (npm workspaces, ``pypi/*/pyproject.toml``), so a new package is checked
without editing this file.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from repo_layout import OWNER, ROOT, SPDX, ids, npm_packages, pypi_packages, read_package_json, read_pyproject

pytest.importorskip("tomllib")  # Python 3.11+; CI runs this suite on 3.14

COPYRIGHT = f"Copyright 2026 {OWNER}"

# sha256 of https://www.apache.org/licenses/LICENSE-2.0.txt with LF line endings.
APACHE_2_0_SHA256 = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
APPENDIX_PLACEHOLDER = "   Copyright [yyyy] [name of copyright owner]"

NPM_PACKAGES = npm_packages()
PYPI_PACKAGES = pypi_packages()
ALL_PACKAGES = NPM_PACKAGES + PYPI_PACKAGES


def _text(path: Path) -> str:
    return path.read_bytes().decode("utf-8").replace("\r\n", "\n")


def test_every_package_was_discovered() -> None:
    assert ids(NPM_PACKAGES) == ["npm/client-core", "npm/core", "npm/producer", "npm/client-web", "npm/client-mobile"]
    assert ids(PYPI_PACKAGES) == ["pypi/core", "pypi/producer"]


def test_license_is_the_apache_2_0_text_with_only_the_appendix_filled_in() -> None:
    text = _text(ROOT / "LICENSE")
    assert text.count(COPYRIGHT) == 1
    original = text.replace(f"   {COPYRIGHT}", APPENDIX_PLACEHOLDER)
    assert hashlib.sha256(original.encode("utf-8")).hexdigest() == APACHE_2_0_SHA256


def test_notice_names_the_project_and_copyright_holder() -> None:
    lines = _text(ROOT / "NOTICE").splitlines()
    assert lines[:2] == ["tingping", COPYRIGHT]


@pytest.mark.parametrize("package", ALL_PACKAGES, ids=ids(ALL_PACKAGES))
@pytest.mark.parametrize("name", ["LICENSE", "NOTICE"])
def test_package_ships_a_byte_identical_copy(package: Path, name: str) -> None:
    assert (package / name).read_bytes() == (ROOT / name).read_bytes()


@pytest.mark.parametrize("package", NPM_PACKAGES, ids=ids(NPM_PACKAGES))
def test_npm_metadata(package: Path) -> None:
    manifest = read_package_json(package)
    assert manifest["license"] == SPDX
    assert manifest["author"] == OWNER
    # npm adds LICENSE to a tarball on its own but never NOTICE, so both are listed explicitly.
    assert {"LICENSE", "NOTICE"} <= set(manifest["files"])


@pytest.mark.parametrize("package", PYPI_PACKAGES, ids=ids(PYPI_PACKAGES))
def test_pypi_metadata(package: Path) -> None:
    data = read_pyproject(package)
    project = data["project"]
    assert project["license"] == SPDX
    assert set(project["license-files"]) == {"LICENSE", "NOTICE"}
    assert project["authors"] == [{"name": OWNER}]
    # PEP 639: a license expression replaces the "License ::" classifiers, and the two must not be mixed.
    assert not [c for c in project.get("classifiers", []) if c.startswith("License ::")]
    assert {"LICENSE", "NOTICE"} <= set(data["tool"]["hatch"]["build"]["targets"]["sdist"]["include"])


@pytest.mark.parametrize(
    "manifest",
    ["npm/package.json", "examples/node-server/package.json", "examples/react-app/package.json"],
)
def test_private_manifests_use_the_same_license(manifest: str) -> None:
    data = json.loads((ROOT / manifest).read_text("utf-8"))
    assert data["private"] is True
    assert data["license"] == SPDX
