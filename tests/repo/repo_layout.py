"""Where the published packages live, and the project facts every one of them must state."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]

REPO_URL = "https://github.com/johnanishg/tingping"
DEFAULT_BRANCH = "main"
OWNER = "InnvoSols Technologies"
SPDX = "Apache-2.0"


def npm_packages() -> list[Path]:
    """Every npm workspace, in the order npm/package.json lists them (also the build order)."""
    workspaces = json.loads((ROOT / "npm" / "package.json").read_text("utf-8"))["workspaces"]
    return [ROOT / "npm" / name for name in workspaces]


def pypi_packages() -> list[Path]:
    return sorted(path.parent for path in (ROOT / "pypi").glob("*/pyproject.toml"))


def rel(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def ids(paths: list[Path]) -> list[str]:
    return [rel(path) for path in paths]


def read_package_json(package: Path) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((package / "package.json").read_text("utf-8"))
    return data


def read_pyproject(package: Path) -> dict[str, Any]:
    import tomllib  # Python 3.11+; the callers skip on 3.10

    with (package / "pyproject.toml").open("rb") as handle:
        data: dict[str, Any] = tomllib.load(handle)
    return data
