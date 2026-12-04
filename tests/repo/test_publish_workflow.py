"""The release workflow publishes every package, dependencies first, through trusted publishing only."""

from __future__ import annotations

import re

import pytest
from repo_layout import ROOT, npm_packages, pypi_packages, read_package_json, read_pyproject

WORKFLOW = (ROOT / ".github" / "workflows" / "publish.yml").read_text("utf-8")
RUNTIME_DEPENDENCY_FIELDS = ("dependencies", "peerDependencies", "optionalDependencies")


def npm_publish_order() -> list[str]:
    loops = re.findall(r"^\s*for pkg in ([^;]+); do$", WORKFLOW, re.MULTILINE)
    assert len(loops) == 1, "expected exactly one npm publish loop"
    order: list[str] = loops[0].split()
    return order


def test_npm_loop_publishes_every_workspace_once() -> None:
    order = npm_publish_order()
    assert len(order) == len(set(order))
    assert sorted(order) == sorted(package.name for package in npm_packages())


def test_npm_loop_publishes_dependencies_first() -> None:
    order = npm_publish_order()
    directory_of = {read_package_json(package)["name"]: package.name for package in npm_packages()}
    for position, directory in enumerate(order):
        manifest = read_package_json(ROOT / "npm" / directory)
        for field in RUNTIME_DEPENDENCY_FIELDS:
            for dependency in manifest.get(field, {}):
                if dependency in directory_of:
                    first = order.index(directory_of[dependency])
                    assert first < position, f"{dependency} must publish before {directory}"


def test_pypi_build_and_publish_cover_every_package() -> None:
    matrices = re.findall(r"^\s*package: \[([^\]]*)\]$", WORKFLOW, re.MULTILINE)
    assert len(matrices) == 2, "expected the pypi-build and pypi-publish matrices"
    for matrix in matrices:
        assert [name.strip() for name in matrix.split(",")] == [package.name for package in pypi_packages()]


def test_each_pypi_project_publishes_from_its_own_environment() -> None:
    # PyPI refuses two pending publishers with the same owner, repository, workflow and environment.
    pytest.importorskip("tomllib")  # Python 3.11+; CI runs this suite on 3.14
    assert "name: pypi-${{ matrix.package }}" in WORKFLOW
    assert "url: https://pypi.org/p/tingping-${{ matrix.package }}" in WORKFLOW
    for package in pypi_packages():
        project = read_pyproject(package)["project"]["name"]
        assert project == f"tingping-{package.name}"
        setup_line = rf'^#\s+{re.escape(project)}\s+environment "pypi-{package.name}"$'
        assert re.search(setup_line, WORKFLOW, re.MULTILINE), f"setup notes miss {project}"


def test_both_registries_use_trusted_publishing_only() -> None:
    # OIDC on both registries: there is no stored token to leak, and npm attaches provenance itself.
    assert "${{ secrets." not in WORKFLOW
    assert "NODE_AUTH_TOKEN" not in WORKFLOW
    assert WORKFLOW.count("id-token: write") == 2  # the npm job and the pypi-publish job


def test_rerunning_a_release_skips_published_versions() -> None:
    assert "skip-existing: true" in WORKFLOW  # PyPI
    assert "is already on npm; skipping" in WORKFLOW  # npm
