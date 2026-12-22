from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, ValidationInfo, field_validator

from app.core.validators import decode_b64
from app.schemas.common import UtcDatetime

# Maximum decoded size of encrypted metadata JSON. Keeps the request header
# comfortably below common 8 KiB proxy header limits.
MAX_METADATA_CIPHERTEXT_BYTES = 2304


class FileEnvelope(BaseModel):
    """Everything the server needs to store an encrypted file, and nothing more."""

    model_config = ConfigDict(extra="forbid")

    v: Literal[1]
    alg: Literal["AES-256-GCM"]
    key_wrap: str
    key_iv: str
    content_iv: str
    metadata_iv: str
    metadata_ct: str

    @field_validator("key_wrap", "key_iv", "content_iv", "metadata_iv")
    @classmethod
    def _fixed_length_b64(cls, value: str, info: ValidationInfo) -> str:
        expected = 48 if info.field_name == "key_wrap" else 12
        decode_b64(value, str(info.field_name), exact_bytes=expected)
        return value

    @field_validator("metadata_ct")
    @classmethod
    def _metadata_ct(cls, value: str) -> str:
        decode_b64(value, "metadata_ct", min_bytes=2, max_bytes=MAX_METADATA_CIPHERTEXT_BYTES)
        return value


class FileOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    ciphertext_size: int
    envelope: FileEnvelope
    created_at: UtcDatetime
    updated_at: UtcDatetime


class FileRenameRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    metadata_iv: str
    metadata_ct: str

    @field_validator("metadata_iv")
    @classmethod
    def _iv(cls, value: str) -> str:
        decode_b64(value, "metadata_iv", exact_bytes=12)
        return value

    @field_validator("metadata_ct")
    @classmethod
    def _ct(cls, value: str) -> str:
        decode_b64(value, "metadata_ct", min_bytes=2, max_bytes=MAX_METADATA_CIPHERTEXT_BYTES)
        return value


class StorageUsage(BaseModel):
    used_bytes: int
    quota_bytes: int


class FileListOut(BaseModel):
    items: list[FileOut]
    total: int
    limit: int
    offset: int
    storage: StorageUsage
