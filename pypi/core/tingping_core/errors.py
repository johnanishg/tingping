"""Protocol errors (PROTOCOL.md §4.4)."""

from __future__ import annotations

from typing import Any

from .protocol import ErrorCode


class TingPingError(Exception):
    """An error that maps directly onto a protocol error response."""

    def __init__(self, status: int, code: ErrorCode, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code: ErrorCode = code
        self.message = message

    def to_envelope(self) -> dict[str, Any]:
        return {"error": {"code": self.code, "message": self.message}}

    def __repr__(self) -> str:
        return f"TingPingError({self.status}, {self.code!r}, {self.message!r})"


def validation_error(message: str) -> TingPingError:
    return TingPingError(400, "VALIDATION_ERROR", message)
