"""AES-256-GCM sealing for relay transports (PROTOCOL.md §7.7).

    sealed = base64(nonce[12] || ciphertext || tag[16])

The layout equals CryptoKit's ``AES.GCM.SealedBox.combined``.
"""

from __future__ import annotations

import base64
import binascii
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

_NONCE_BYTES = 12
_TAG_BYTES = 16


def _decode_key(key_base64: str) -> bytes:
    try:
        key = base64.b64decode(key_base64, validate=True)
    except binascii.Error:
        raise ValueError("encryption key must be standard base64") from None
    if len(key) != 32:
        raise ValueError("encryption key must decode to exactly 32 bytes")
    return key


def generate_encryption_key() -> str:
    """A new random device encryption key (standard base64, 32 bytes)."""
    return base64.b64encode(os.urandom(32)).decode("ascii")


def seal_payload(key_base64: str, plaintext: str, nonce: bytes | None = None) -> str:
    nonce = os.urandom(_NONCE_BYTES) if nonce is None else nonce
    if len(nonce) != _NONCE_BYTES:
        raise ValueError("nonce must be 12 bytes")
    sealed = AESGCM(_decode_key(key_base64)).encrypt(nonce, plaintext.encode("utf-8"), None)
    return base64.b64encode(nonce + sealed).decode("ascii")


def open_payload(key_base64: str, sealed: str) -> str:
    raw = base64.b64decode(sealed)
    if len(raw) < _NONCE_BYTES + _TAG_BYTES:
        raise ValueError("sealed payload is too short")
    plain = AESGCM(_decode_key(key_base64)).decrypt(raw[:_NONCE_BYTES], raw[_NONCE_BYTES:], None)
    return plain.decode("utf-8")
