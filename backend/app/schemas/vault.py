from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.validators import decode_b64


class VaultKeyEnvelope(BaseModel):
    """Client-side wrapped vault master key. Opaque to the server."""

    model_config = ConfigDict(extra="forbid")

    kdf_algorithm: Literal["PBKDF2-SHA256"] = "PBKDF2-SHA256"
    kdf_salt: str
    kdf_iterations: int = Field(ge=600_000, le=2_000_000)
    wrap_algorithm: Literal["AES-256-GCM"] = "AES-256-GCM"
    wrapped_key: str
    wrap_iv: str

    @field_validator("kdf_salt")
    @classmethod
    def _salt(cls, value: str) -> str:
        decode_b64(value, "kdf_salt", exact_bytes=16)
        return value

    @field_validator("wrapped_key")
    @classmethod
    def _wrapped_key(cls, value: str) -> str:
        # 32-byte key + 16-byte GCM tag
        decode_b64(value, "wrapped_key", exact_bytes=48)
        return value

    @field_validator("wrap_iv")
    @classmethod
    def _wrap_iv(cls, value: str) -> str:
        decode_b64(value, "wrap_iv", exact_bytes=12)
        return value


class VaultInitializeRequest(VaultKeyEnvelope):
    pass


class VaultRewrapRequest(VaultKeyEnvelope):
    current_password: str = Field(min_length=1, max_length=128)


class VaultOut(BaseModel):
    initialized: bool
    kdf_algorithm: str | None = None
    kdf_salt: str | None = None
    kdf_iterations: int | None = None
    wrap_algorithm: str | None = None
    wrapped_key: str | None = None
    wrap_iv: str | None = None
    updated_at: str | None = None
