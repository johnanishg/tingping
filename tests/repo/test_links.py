"""Package metadata points at the GitHub repository, and every Markdown link resolves where it is rendered.

Published READMEs are rendered on npmjs.com and pypi.org, where a relative link has no repository
to resolve against, so their links must be absolute. Markdown read only on GitHub may link
relatively. Either way, a link into this repository must name a file that exists.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from repo_layout import (
    DEFAULT_BRANCH,
    REPO_URL,
    ROOT,
    ids,
    npm_packages,
    pypi_packages,
    read_package_json,
    read_pyproject,
    rel,
)

NPM_PACKAGES = npm_packages()
PYPI_PACKAGES = pypi_packages()
PUBLISHED_READMES = [package / "README.md" for package in NPM_PACKAGES + PYPI_PACKAGES]
GITHUB_ONLY_MARKDOWN = [
    ROOT / "README.md",
    ROOT / "PROTOCOL.md",
    ROOT / "CLAUDE.md",
    ROOT / ".github" / "pull_request_template.md",
    ROOT / "examples" / "README.md",
    *sorted((ROOT / "examples").glob("*/README.md")),
]

FENCED_BLOCK = re.compile(r"^(`{3,}|~{3,}).*?^\1[ \t]*$", re.MULTILINE | re.DOTALL)
INLINE_CODE = re.compile(r"`[^`\n]*`")
LINK_TARGET = re.compile(r"\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
IN_REPO = re.compile(rf"^{re.escape(REPO_URL)}/(?:blob|tree)/{DEFAULT_BRANCH}/([^#?]+)")
WORKFLOW = re.compile(rf"^{re.escape(REPO_URL)}/actions/workflows/([^/#?]+)")


def link_targets(markdown: Path) -> list[str]:
    """Targets of inline links and images, ignoring anything inside code."""
    text = FENCED_BLOCK.sub("", markdown.read_text("utf-8"))
    text = INLINE_CODE.sub("code", text)
    return LINK_TARGET.findall(text)


def is_absolute(target: str) -> bool:
    return target.startswith(("https://", "http://", "mailto:"))


def missing_repo_paths(markdown: Path) -> list[str]:
    """Links into this repository, absolute or relative, whose file does not exist."""
    missing = []
    for target in link_targets(markdown):
        if target.startswith("#"):
            continue
        if is_absolute(target):
            if match := IN_REPO.match(target):
                path = ROOT / match.group(1)
            elif match := WORKFLOW.match(target):
                path = ROOT / ".github" / "workflows" / match.group(1)
            else:
                continue
        else:
            path = markdown.parent / target.split("#", 1)[0]
        if not path.exists():
            missing.append(target)
    return missing


def test_link_scanner_skips_code_and_finds_links(tmp_path: Path) -> None:
    sample = tmp_path / "sample.md"
    sample.write_text(
        'See [a](https://example.com/a) and ![b](b.png "title").\n'
        "`not [a](link)` here.\n"
        "```md\n[c](inside-a-fence)\n```\n"
        "[`d`](#anchor) and [e](missing.md#part)\n",
        "utf-8",
    )
    assert link_targets(sample) == ["https://example.com/a", "b.png", "#anchor", "missing.md#part"]
    assert missing_repo_paths(sample) == ["b.png", "missing.md#part"]


@pytest.mark.parametrize("package", NPM_PACKAGES, ids=ids(NPM_PACKAGES))
def test_npm_repository_fields(package: Path) -> None:
    manifest = read_package_json(package)
    # npm trusted publishing rejects a publish whose repository does not match the workflow's repository.
    assert manifest["repository"] == {"type": "git", "url": f"git+{REPO_URL}.git", "directory": rel(package)}
    assert manifest["homepage"] == f"{REPO_URL}/tree/{DEFAULT_BRANCH}/{rel(package)}#readme"
    assert manifest["bugs"] == {"url": f"{REPO_URL}/issues"}


@pytest.mark.parametrize("package", PYPI_PACKAGES, ids=ids(PYPI_PACKAGES))
def test_pypi_project_urls(package: Path) -> None:
    pytest.importorskip("tomllib")  # Python 3.11+; CI runs this suite on 3.14
    assert read_pyproject(package)["project"]["urls"] == {
        "Homepage": REPO_URL,
        "Source": f"{REPO_URL}/tree/{DEFAULT_BRANCH}/{rel(package)}",
        "Issues": f"{REPO_URL}/issues",
    }


@pytest.mark.parametrize("readme", PUBLISHED_READMES, ids=ids(PUBLISHED_READMES))
def test_published_readme_links_are_absolute(readme: Path) -> None:
    relative = [t for t in link_targets(readme) if not (is_absolute(t) or t.startswith("#"))]
    assert relative == [], "npmjs.com and pypi.org cannot resolve these; link to the repository instead"


ALL_MARKDOWN = PUBLISHED_READMES + GITHUB_ONLY_MARKDOWN


@pytest.mark.parametrize("markdown", ALL_MARKDOWN, ids=ids(ALL_MARKDOWN))
def test_links_into_the_repository_resolve(markdown: Path) -> None:
    assert missing_repo_paths(markdown) == []
