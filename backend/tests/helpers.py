from __future__ import annotations

import base64
import json
import secrets
from typing import Any

from httpx import AsyncClient, Response


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def decode_b64url(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def make_envelope(
    *,
    name: str = "notes.txt",
    mime: str = "text/plain",
    size: int = 32,
    metadata_iv: bytes | None = None,
    metadata_ct: bytes | None = None,
) -> dict[str, str]:
    metadata = json.dumps({"name": name, "mime": mime, "size": size}, separators=(",", ":")).encode()
    if metadata_ct is None:
        metadata_ct = metadata + b"\x00" * 16
    return {
        "v": 1,
        "alg": "AES-256-GCM",
        "key_wrap": b64(secrets.token_bytes(48)),
        "key_iv": b64(secrets.token_bytes(12)),
        "content_iv": b64(secrets.token_bytes(12)),
        "metadata_iv": b64(metadata_iv or secrets.token_bytes(12)),
        "metadata_ct": b64(metadata_ct),
    }


def envelope_header(envelope: dict[str, Any]) -> str:
    return b64url(json.dumps(envelope, separators=(",", ":")).encode("utf-8"))


def ciphertext(size: int = 32) -> bytes:
    """Opaque ciphertext-shaped bytes (at least one GCM tag worth)."""
    return secrets.token_bytes(max(16, size))


async def register(
    client: AsyncClient,
    *,
    email: str = "ada@example.com",
    name: str = "Ada Lovelace",
    password: str = "Correct-Horse-7-Battery!",
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/auth/register", json={"name": name, "email": email, "password": password}
    )
    assert response.status_code == 201, response.text
    data = response.json()
    return {
        "response": response,
        "user": data["user"],
        "access_token": data["access_token"],
        "headers": {"Authorization": f"Bearer {data['access_token']}"},
    }


async def upload(
    client: AsyncClient,
    headers: dict[str, str],
    *,
    body: bytes | None = None,
    envelope: dict[str, Any] | None = None,
    header: str | None = None,
    extra_headers: dict[str, str] | None = None,
) -> Response:
    env = envelope or make_envelope()
    request_headers = {
        **headers,
        "Content-Type": "application/octet-stream",
        "X-Vault-Envelope": header if header is not None else envelope_header(env),
    }
    if extra_headers:
        request_headers.update(extra_headers)
    payload = body if body is not None else ciphertext()
    return await client.post("/api/v1/files", content=payload, headers=request_headers)
