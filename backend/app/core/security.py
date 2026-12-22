"""Cryptographic primitives for authentication and token-at-rest encryption.

Threat-model note: the server never receives vault passphrases, vault master
keys, file keys or plaintext file contents. This module only handles account
authentication material and OAuth tokens.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Any

import jwt
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from cryptography.fernet import Fernet, InvalidToken, MultiFernet

from app.core.config import Settings

JWT_ISSUER = "northvault"
JWT_AUDIENCE = "northvault-api"
ACCESS_TOKEN_TYPE = "access"
REFRESH_TOKEN_TYPE = "refresh"


def utcnow() -> datetime:
    return datetime.now(UTC)


def as_utc(value: datetime) -> datetime:
    """SQLite drops timezone info; all stored timestamps are UTC by contract."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


# --------------------------------------------------------------------- auth
@lru_cache(maxsize=16)
def _password_hasher(memory_cost: int, time_cost: int, parallelism: int) -> PasswordHasher:
    return PasswordHasher(
        time_cost=time_cost,
        memory_cost=memory_cost,
        parallelism=parallelism,
        hash_len=32,
        salt_len=16,
    )


def get_password_hasher(settings: Settings) -> PasswordHasher:
    return _password_hasher(
        settings.password_memory_cost,
        settings.password_time_cost,
        settings.password_parallelism,
    )


def hash_password(password: str, settings: Settings) -> str:
    return get_password_hasher(settings).hash(password)


def verify_password(password: str, password_hash: str, settings: Settings) -> tuple[bool, bool]:
    """Return ``(is_valid, needs_rehash)``; malformed hashes fail closed."""
    hasher = get_password_hasher(settings)
    try:
        hasher.verify(password_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False, False
    try:
        needs_rehash = hasher.check_needs_rehash(password_hash)
    except InvalidHashError:
        needs_rehash = True
    return True, needs_rehash


def dummy_password_check(password: str, settings: Settings) -> None:
    """Burn comparable CPU/memory for unknown accounts to reduce enumeration."""
    hasher = get_password_hasher(settings)
    try:
        hasher.verify(hasher.hash("northvault-timing-equalizer"), password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        pass


# ------------------------------------------------------------------ tokens
def _create_jwt(
    *,
    user_id: str,
    session_id: str,
    token_type: str,
    lifetime: timedelta,
    settings: Settings,
) -> tuple[str, datetime]:
    now = utcnow()
    expires_at = now + lifetime
    payload = {
        "iss": JWT_ISSUER,
        "aud": JWT_AUDIENCE,
        "sub": user_id,
        "sid": session_id,
        "typ": token_type,
        "jti": secrets.token_urlsafe(24),
        "iat": int(now.timestamp()),
        "exp": int(expires_at.timestamp()),
    }
    token = jwt.encode(payload, settings.secret_key, algorithm="HS256", headers={"typ": "JWT"})
    return token, expires_at


def create_access_token(user_id: str, session_id: str, settings: Settings) -> tuple[str, int]:
    token, _ = _create_jwt(
        user_id=user_id,
        session_id=session_id,
        token_type=ACCESS_TOKEN_TYPE,
        lifetime=timedelta(minutes=settings.access_token_minutes),
        settings=settings,
    )
    return token, settings.access_token_minutes * 60


def create_refresh_token(user_id: str, session_id: str, settings: Settings) -> tuple[str, datetime]:
    return _create_jwt(
        user_id=user_id,
        session_id=session_id,
        token_type=REFRESH_TOKEN_TYPE,
        lifetime=timedelta(days=settings.refresh_token_days),
        settings=settings,
    )


def decode_token(token: str, *, expected_type: str, settings: Settings) -> dict[str, Any]:
    """Decode and strictly validate a JWT. Raises ``jwt.PyJWTError``."""
    payload = jwt.decode(
        token,
        settings.secret_key,
        algorithms=["HS256"],
        audience=JWT_AUDIENCE,
        issuer=JWT_ISSUER,
        options={"require": ["exp", "iat", "sub", "sid", "typ", "jti", "aud", "iss"]},
    )
    if payload.get("typ") != expected_type:
        raise jwt.InvalidTokenError("Unexpected token type")
    return payload


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def constant_time_equals(left: str, right: str) -> bool:
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


def new_secret_token(num_bytes: int = 32) -> str:
    return secrets.token_urlsafe(num_bytes)


def hash_ip(ip_address: str | None, settings: Settings) -> str | None:
    if not ip_address:
        return None
    digest = hmac.new(
        settings.secret_key.encode("utf-8"),
        b"northvault-ip:" + ip_address.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return digest[:32]


# ------------------------------------------------------------ token cipher
class TokenCipherError(Exception):
    pass


class TokenCipher:
    """Encrypts OAuth token bundles at rest using Fernet (AES-128-CBC + HMAC).

    Supports key rotation: put the new key first in TOKEN_ENCRYPTION_KEY and
    keep old keys after it. New writes use the first key; reads try each.
    """

    def __init__(self, keys: list[bytes]) -> None:
        if not keys:
            raise ValueError("At least one token encryption key is required")
        self._fernet = MultiFernet([Fernet(key) for key in keys])
        self._keys = list(keys)

    def encrypt(self, payload: dict[str, Any]) -> str:
        raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
        return self._fernet.encrypt(raw).decode("ascii")

    def decrypt(self, token: str) -> dict[str, Any]:
        try:
            raw = self._fernet.decrypt(token.encode("ascii"))
            data = json.loads(raw.decode("utf-8"))
        except (InvalidToken, ValueError, TypeError, UnicodeError) as exc:
            raise TokenCipherError("Stored token bundle cannot be decrypted") from exc
        if not isinstance(data, dict):
            raise TokenCipherError("Stored token bundle has an unexpected shape")
        return data

    def rotate(self, token: str) -> str | None:
        """Return a re-encrypted token if it used an older key, else ``None``."""
        try:
            Fernet(self._keys[0]).decrypt(token.encode("ascii"))
            return None
        except InvalidToken:
            pass
        except (ValueError, TypeError) as exc:
            raise TokenCipherError("Stored token bundle cannot be decrypted") from exc
        try:
            rotated = self._fernet.rotate(token.encode("ascii"))
        except InvalidToken as exc:
            raise TokenCipherError("Stored token bundle cannot be decrypted") from exc
        return rotated.decode("ascii")


def generate_fernet_key() -> str:
    return Fernet.generate_key().decode("ascii")


# -------------------------------------------------------------------- PKCE
def _b64url_no_padding(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def create_pkce_pair() -> tuple[str, str]:
    """Return ``(code_verifier, code_challenge)`` using S256."""
    verifier = _b64url_no_padding(secrets.token_bytes(64))
    challenge = _b64url_no_padding(hashlib.sha256(verifier.encode("ascii")).digest())
    return verifier, challenge
