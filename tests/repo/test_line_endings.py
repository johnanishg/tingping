"""Every text file in the repository uses LF line endings.

``.gitattributes`` makes git store LF, but tools on Windows (``Path.write_text`` without
``newline="\\n"``, some editors) can still leave CRLF in the working tree, where the bytes differ
from what is committed. This catches that before a commit.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest
from repo_layout import ROOT, rel


def repository_files() -> list[Path]:
    """Tracked files plus untracked ones that are not ignored, i.e. what the next commit could contain."""
    git = shutil.which("git")
    if git is None or not (ROOT / ".git").exists():
        pytest.skip("needs a git checkout to list the repository's files")
    listing = subprocess.run(
        [git, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=ROOT,
        capture_output=True,
        check=True,
    ).stdout
    return [ROOT / name for name in listing.decode("utf-8").split("\0") if name]


def test_text_files_use_lf_line_endings() -> None:
    with_cr = []
    for path in repository_files():
        if not path.is_file():  # deleted from the working tree but still in the index
            continue
        data = path.read_bytes()
        if b"\0" in data:  # binary
            continue
        if b"\r" in data:
            with_cr.append(rel(path))
    assert with_cr == []
