from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator

from app.schemas.common import UtcDatetime

COMMON_PASSWORDS = frozenset(
    {
        "123456789012",
        "password1234",
        "password12345",
        "qwertyuiop12",
        "qwerty123456",
        "letmein12345",
        "welcome12345",
        "admin1234567",
        "iloveyou1234",
        "abc123456789",
        "football1234",
        "monkey123456",
        "dragon123456",
        "sunshine1234",
        "princess1234",
        "northvault12",
        "changeme1234",
        "passwordpassword",
        "123456789abc",
    }
)


def validate_password_strength(value: str) -> str:
    if len(value) < 12:
        raise ValueError("Password must be at least 12 characters long")
    if len(value) > 128:
        raise ValueError("Password must be at most 128 characters long")
    if value.lower() in COMMON_PASSWORDS:
        raise ValueError("This password is too common; choose something unique")
    classes = sum(
        [
            any(ch.islower() for ch in value),
            any(ch.isupper() for ch in value),
            any(ch.isdigit() for ch in value),
            any(not ch.isalnum() for ch in value),
        ]
    )
    # Long passphrases are fine with two classes; short ones need three.
    if len(value) < 16 and classes < 3:
        raise ValueError(
            "Use at least 12 characters with a mix of upper/lowercase letters, "
            "numbers and symbols, or a 16+ character passphrase"
        )
    return value


class RegisterRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    password: str
    name: str = Field(min_length=1, max_length=80)

    @field_validator("password")
    @classmethod
    def _password(cls, value: str) -> str:
        return validate_password_strength(value)

    @field_validator("name")
    @classmethod
    def _name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Name cannot be blank")
        return cleaned


class LoginRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: EmailStr
    password: str = Field(min_length=1, max_length=128)


class UserOut(BaseModel):
    id: str
    email: str
    name: str
    storage_used_bytes: int
    storage_quota_bytes: int
    vault_initialized: bool
    created_at: UtcDatetime


class TokenResponse(BaseModel):
    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_in: int
    user: UserOut
    # Also set as a readable cookie. Returned in the body so a cross-origin
    # frontend (e.g. Vercel) that cannot read API-host cookies can echo it in
    # the X-CSRF-Token header. It is useless without the HttpOnly refresh cookie.
    csrf_token: str


class SessionOut(BaseModel):
    id: str
    current: bool
    created_at: UtcDatetime
    last_used_at: UtcDatetime
    expires_at: UtcDatetime
    ip_hash: str | None = None
    user_agent: str | None = None


class SessionListOut(BaseModel):
    sessions: list[SessionOut]


class UpdateProfileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=80)

    @field_validator("name")
    @classmethod
    def _name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Name cannot be blank")
        return cleaned


class ChangePasswordRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    current_password: str = Field(min_length=1, max_length=128)
    new_password: str

    @field_validator("new_password")
    @classmethod
    def _password(cls, value: str) -> str:
        return validate_password_strength(value)


class DeleteAccountRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    password: str = Field(min_length=1, max_length=128)
