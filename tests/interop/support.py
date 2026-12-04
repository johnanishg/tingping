"""Runs the Node scripts in node/ as subprocesses and a tingping-core app on uvicorn."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import socket
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[2]
NODE_DIR = Path(__file__).resolve().parent / "node"
REQUIRED_BUILDS = ["core", "producer", "client-core"]


def node_binary() -> str:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node is not installed")
    missing = [p for p in REQUIRED_BUILDS if not (ROOT / "npm" / p / "dist" / "esm" / "index.js").exists()]
    if missing:
        pytest.skip(f"npm packages not built ({', '.join(missing)}): run `npm ci && npm run build` in npm/")
    return node


class NodeProcess:
    """A Node script that prints one JSON object per line."""

    def __init__(self, process: asyncio.subprocess.Process, name: str) -> None:
        self.process = process
        self.name = name
        self.messages: list[dict[str, Any]] = []

    @classmethod
    async def start(cls, script: str, *args: str, env: dict[str, str] | None = None) -> NodeProcess:
        process = await asyncio.create_subprocess_exec(
            node_binary(),
            "--disable-warning=ExperimentalWarning",
            str(NODE_DIR / script),
            *args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env={**os.environ, **(env or {})},
        )
        return cls(process, script)

    async def expect(self, event: str, timeout: float = 15.0) -> dict[str, Any]:
        """The next message with this ``event`` (earlier ones are kept in ``messages``)."""
        assert self.process.stdout is not None
        while True:
            try:
                line = await asyncio.wait_for(self.process.stdout.readline(), timeout)
            except asyncio.TimeoutError:
                raise AssertionError(f"{self.name}: no {event!r} within {timeout} s; got {self.messages}") from None
            if not line:
                stderr = await self.stderr()
                raise AssertionError(f"{self.name} exited before {event!r}; got {self.messages}\n{stderr}")
            message = json.loads(line)
            self.messages.append(message)
            if message.get("event") == event:
                return dict(message)

    async def stderr(self) -> str:
        assert self.process.stderr is not None
        with contextlib.suppress(asyncio.TimeoutError):
            return (await asyncio.wait_for(self.process.stderr.read(), 5)).decode(errors="replace")
        return ""

    async def stop(self, timeout: float = 10.0) -> int:
        """Closes stdin (the scripts' shutdown signal) and waits for the exit code."""
        if self.process.stdin is not None and not self.process.stdin.is_closing():
            self.process.stdin.close()
        try:
            return await asyncio.wait_for(self.process.wait(), timeout)
        except asyncio.TimeoutError:
            self.process.kill()
            await self.process.wait()
            raise AssertionError(f"{self.name} did not exit after stdin closed") from None


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@contextlib.asynccontextmanager
async def serve(app: Any) -> AsyncIterator[str]:
    """Runs an ASGI app on uvicorn inside the current event loop; yields its base URL."""
    import uvicorn

    port = free_port()
    config = uvicorn.Config(
        app, host="127.0.0.1", port=port, log_level="warning", lifespan="off", ws="websockets-sansio"
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    for _ in range(500):
        if server.started:
            break
        if task.done():
            task.result()
        await asyncio.sleep(0.01)
    else:
        raise RuntimeError("uvicorn did not start")
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, timeout=10)


async def ws_frames(url: str, path: str, **kwargs: Any) -> Any:
    import websockets

    return await websockets.connect(url.replace("http", "ws", 1) + path, **kwargs)


async def next_frame(conn: Any, frame_type: str, timeout: float = 10.0) -> dict[str, Any]:
    while True:
        frame = json.loads(await asyncio.wait_for(conn.recv(), timeout))
        if frame["type"] == frame_type:
            return dict(frame)
