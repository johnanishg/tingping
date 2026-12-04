"""A tiny threaded HTTP server for exercising the default urllib transport."""

from __future__ import annotations

import contextlib
import json
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


@dataclass
class Received:
    path: str
    headers: dict[str, str]
    body: bytes


@dataclass
class Recorder:
    requests: list[Received] = field(default_factory=list)


def _handler(recorder: Recorder) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            return

        def _reply(self, code: int, body: bytes = b"", headers: dict[str, str] | None = None) -> None:
            self.send_response(code)
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            recorder.requests.append(Received(self.path, {k.lower(): v for k, v in self.headers.items()}, body))
            if self.path == "/ok":
                event_id = json.loads(body)["id"] if body else None
                self._reply(
                    202,
                    json.dumps({"status": "accepted", "event_id": event_id}).encode(),
                    {"Content-Type": "application/json"},
                )
            elif self.path == "/bad":
                self._reply(400, b'{"error":{"code":"VALIDATION_ERROR","message":"nope"}}', {"Retry-After": "7"})
            elif self.path == "/redirect":
                self._reply(307, headers={"Location": "/ok"})
            elif self.path == "/slow":
                time.sleep(1.5)
                self._reply(202)
            else:
                self._reply(404)

    return Handler


@contextlib.contextmanager
def http_server() -> Iterator[tuple[str, Recorder]]:
    recorder = Recorder()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(recorder))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", recorder
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)
