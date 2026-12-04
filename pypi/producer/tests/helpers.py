"""Scripted transports and small waiting helpers for the producer tests."""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Union

from tingping_producer import HttpResponse

ENDPOINT = "https://api.example.com/tingping/dispatch"
API_KEY = "tp_live_agent_01"
API_SECRET = "secret"


@dataclass
class Call:
    url: str
    headers: dict[str, str]
    body: bytes
    timeout: float

    @property
    def event_id(self) -> str:
        return str(json.loads(self.body)["id"])


Reply = Union[HttpResponse, BaseException]
Responder = Callable[[Call], Reply]


def accepted(_call: Call | None = None) -> HttpResponse:
    return HttpResponse(202, {"content-type": "application/json"}, '{"status":"accepted"}')


def status(code: int, headers: Mapping[str, str] | None = None, text: str = "") -> Responder:
    return lambda _call: HttpResponse(code, dict(headers or {}), text)


def offline(_call: Call | None = None) -> BaseException:
    return ConnectionRefusedError("[Errno 111] Connection refused")


def envelope(code: str) -> str:
    return json.dumps({"error": {"code": code, "message": code.lower()}})


@dataclass
class ScriptedTransport:
    """Each call takes the next responder; the last one repeats."""

    responders: list[Responder]
    calls: list[Call] = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def __call__(self, url: str, headers: Mapping[str, str], body: bytes, timeout: float) -> HttpResponse:
        with self.lock:
            call = Call(url, dict(headers), body, timeout)
            self.calls.append(call)
            responder = self.responders[min(len(self.calls) - 1, len(self.responders) - 1)]
        reply = responder(call)
        if isinstance(reply, BaseException):
            raise reply
        return reply

    @property
    def event_ids(self) -> list[str]:
        with self.lock:
            return [c.event_id for c in self.calls]


@dataclass
class AsyncScriptedTransport:
    responders: list[Responder]
    calls: list[Call] = field(default_factory=list)

    async def __call__(self, url: str, headers: Mapping[str, str], body: bytes, timeout: float) -> HttpResponse:
        call = Call(url, dict(headers), body, timeout)
        self.calls.append(call)
        responder = self.responders[min(len(self.calls) - 1, len(self.responders) - 1)]
        await asyncio.sleep(0)
        reply = responder(call)
        if isinstance(reply, BaseException):
            raise reply
        return reply

    @property
    def event_ids(self) -> list[str]:
        return [c.event_id for c in self.calls]


def wait_until(predicate: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met in time")
        time.sleep(0.005)


async def async_wait_until(predicate: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met in time")
        await asyncio.sleep(0.005)


class Clock:
    """A settable millisecond clock that starts at a fixed instant."""

    def __init__(self, start: int = 1_735_689_600_000) -> None:
        self.value = start
        self._lock = threading.Lock()

    def __call__(self) -> int:
        with self._lock:
            return self.value

    def advance(self, ms: int) -> None:
        with self._lock:
            self.value += ms
