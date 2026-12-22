"""Reusable validation helpers (strict base64, bounded strings)."""

from __future__ import annotations

import base64
import binascii


def decode_b64(
    value: str,
    field: str,
    *,
    exact_bytes: int | None = None,
    min_bytes: int | None = None,
    max_bytes: int | None = None,
) -> bytes:
    """Strictly decode canonical standard base64 (as produced by browser btoa)."""
    if not isinstance(value, str) or not value:
        raise ValueError(f"{field} must be a non-empty base64 string")
    try:
        raw = base64.b64decode(value.encode("ascii"), validate=True)
    except (binascii.Error, UnicodeEncodeError, ValueError) as exc:
        raise ValueError(f"{field} must be valid base64") from exc
    if base64.b64encode(raw).decode("ascii") != value:
        raise ValueError(f"{field} must use canonical base64 encoding")
    if exact_bytes is not None and len(raw) != exact_bytes:
        raise ValueError(f"{field} must decode to exactly {exact_bytes} bytes")
    if min_bytes is not None and len(raw) < min_bytes:
        raise ValueError(f"{field} is too short")
    if max_bytes is not None and len(raw) > max_bytes:
        raise ValueError(f"{field} is too long")
    return raw


def decode_b64url(value: str, field: str, *, max_chars: int) -> bytes:
    """Strictly decode unpadded base64url."""
    if not isinstance(value, str) or not value or len(value) > max_chars:
        raise ValueError(f"{field} is missing or too long")
    if not all(ch.isalnum() or ch in "-_" for ch in value):
        raise ValueError(f"{field} must be base64url")
    padded = value + "=" * (-len(value) % 4)
    try:
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
    except (binascii.Error, UnicodeEncodeError, ValueError) as exc:
        raise ValueError(f"{field} must be valid base64url") from exc
    if base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii") != value:
        raise ValueError(f"{field} must use canonical base64url encoding")
    return raw


def encode_b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
