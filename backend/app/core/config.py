"""Application configuration.

Everything security-sensitive is explicit. Production deployments fail closed
when secrets are weak, cookies are not marked Secure, or CORS is too broad.
"""

from __future__ import annotations

import binascii
from functools import lru_cache
from typing import Literal
from urllib.parse import urlsplit

from cryptography.fernet import Fernet
from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

WEAK_SECRET_MARKERS = (
    "change-me",
    "changeme",
    "replace-me",
    "your-secret",
    "dev-secret",
    "example",
)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"),
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    # ------------------------------------------------------------------ app
    app_name: str = "Northvault API"
    environment: Literal["development", "test", "production"] = "development"
    debug: bool = False
    api_v1_prefix: str = "/api/v1"
    auto_create_tables: bool = False

    # -------------------------------------------------------------- secrets
    secret_key: str
    token_encryption_key: str
    access_token_minutes: int = 15
    refresh_token_days: int = 14

    # -------------------------------------------------------------- network
    database_url: str
    mongo_url: str = "mongodb://localhost:27017"
    mongo_db: str = "northvault"
    cors_origins: str = "http://localhost:3000"
    allowed_hosts: str = "localhost,127.0.0.1,testserver"
    public_api_url: str = "http://localhost:8000"
    frontend_url: str = "http://localhost:3000"
    trusted_proxy_headers: bool = True

    # -------------------------------------------------------------- cookies
    cookie_secure: bool = False
    cookie_samesite: Literal["lax", "strict", "none"] = "lax"
    cookie_domain: str = ""
    refresh_cookie_name: str = "nv_refresh"
    csrf_cookie_name: str = "nv_csrf"

    # -------------------------------------------------------------- storage
    storage_dir: str = "./var/storage"
    max_upload_mb: int = 100
    default_storage_quota_mb: int = 5120

    # --------------------------------------------------------------- crypto
    password_memory_cost: int = 65536
    password_time_cost: int = 3
    password_parallelism: int = 4
    login_max_attempts: int = 5
    login_lockout_minutes: int = 15

    # ---------------------------------------------------------------- audit
    audit_retention_days: int = 180
    # "memory" keeps audit events in process memory only (local testing without
    # MongoDB). Production guards reject it.
    audit_backend: Literal["mongo", "memory"] = "mongo"

    # ------------------------------------------------------------ providers
    google_client_id: str = ""
    google_client_secret: str = ""
    dropbox_client_id: str = ""
    dropbox_client_secret: str = ""
    microsoft_client_id: str = ""
    microsoft_client_secret: str = ""
    microsoft_tenant: str = "common"

    # ------------------------------------------------------------ validators
    @field_validator("token_encryption_key")
    @classmethod
    def _validate_fernet_keys(cls, value: str) -> str:
        keys = [part.strip() for part in value.split(",") if part.strip()]
        if not keys:
            raise ValueError("TOKEN_ENCRYPTION_KEY must contain at least one Fernet key")
        for key in keys:
            try:
                Fernet(key.encode("ascii"))
            except (ValueError, TypeError, binascii.Error) as exc:
                raise ValueError(
                    "Each TOKEN_ENCRYPTION_KEY entry must be a valid Fernet key"
                ) from exc
        return ",".join(keys)

    @field_validator("database_url")
    @classmethod
    def _validate_database_url(cls, value: str) -> str:
        if not (
            value.startswith("postgresql+asyncpg://")
            or value.startswith("sqlite+aiosqlite://")
        ):
            raise ValueError("DATABASE_URL must use postgresql+asyncpg:// (or sqlite+aiosqlite:// in tests)")
        return value

    @field_validator("max_upload_mb", "default_storage_quota_mb")
    @classmethod
    def _positive(cls, value: int) -> int:
        if value < 1:
            raise ValueError("must be at least 1")
        return value

    @field_validator("access_token_minutes")
    @classmethod
    def _reasonable_access_ttl(cls, value: int) -> int:
        if value < 1 or value > 120:
            raise ValueError("ACCESS_TOKEN_MINUTES must be between 1 and 120")
        return value

    @field_validator("public_api_url", "frontend_url")
    @classmethod
    def _validate_url(cls, value: str) -> str:
        cleaned = value.rstrip("/")
        parsed = urlsplit(cleaned)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("must be an absolute http(s) URL")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("must not contain credentials, query string or fragment")
        if parsed.path not in {"", "/"}:
            raise ValueError("must not contain a path (use the origin only)")
        return cleaned

    @field_validator("microsoft_tenant")
    @classmethod
    def _validate_tenant(cls, value: str) -> str:
        tenant = value.strip()
        if not tenant or any(ch in tenant for ch in "/?#"):
            raise ValueError("MICROSOFT_TENANT must be a tenant id, domain or 'common'")
        return tenant

    @model_validator(mode="after")
    def _validate_security_posture(self) -> Settings:
        if len(self.secret_key.encode("utf-8")) < 32:
            raise ValueError("SECRET_KEY must be at least 32 characters")
        lowered_secret = self.secret_key.lower()
        if any(marker in lowered_secret for marker in WEAK_SECRET_MARKERS):
            raise ValueError("SECRET_KEY looks like a placeholder; generate a random secret")

        if "*" in self.cors_origin_list:
            raise ValueError("CORS_ORIGINS must list explicit origins, never '*'")

        if self.cookie_samesite == "none" and not self.cookie_secure:
            raise ValueError("SameSite=None cookies require COOKIE_SECURE=true")

        for origin in self.cors_origin_list:
            parsed = urlsplit(origin)
            if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.path not in {"", "/"}:
                raise ValueError(f"Invalid CORS origin: {origin!r}")

        if self.environment == "production":
            if self.debug:
                raise ValueError("DEBUG must be false in production")
            if not self.cookie_secure:
                raise ValueError("COOKIE_SECURE must be true in production")
            if not self.frontend_url.startswith("https://"):
                raise ValueError("FRONTEND_URL must use https in production")
            if not self.public_api_url.startswith("https://"):
                raise ValueError("PUBLIC_API_URL must use https in production")
            if not self.database_url.startswith("postgresql+asyncpg://"):
                raise ValueError("Production requires PostgreSQL via postgresql+asyncpg://")
            for origin in self.cors_origin_list:
                if not origin.startswith("https://"):
                    raise ValueError("Production CORS origins must use https")
            if "*" in self.trusted_host_list:
                raise ValueError("ALLOWED_HOSTS must be explicit in production")
            if self.audit_backend != "mongo":
                raise ValueError("AUDIT_BACKEND must be 'mongo' in production")
        return self

    # -------------------------------------------------------------- helpers
    @property
    def cors_origin_list(self) -> list[str]:
        return [origin.strip().rstrip("/") for origin in self.cors_origins.split(",") if origin.strip()]

    @property
    def trusted_host_list(self) -> list[str]:
        return [host.strip() for host in self.allowed_hosts.split(",") if host.strip()]

    @property
    def fernet_keys(self) -> list[bytes]:
        return [key.encode("ascii") for key in self.token_encryption_key.split(",") if key]

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024

    @property
    def default_storage_quota_bytes(self) -> int:
        return self.default_storage_quota_mb * 1024 * 1024

    @property
    def refresh_cookie_path(self) -> str:
        return f"{self.api_v1_prefix}/auth"

    @property
    def is_production(self) -> bool:
        return self.environment == "production"

    def provider_redirect_uri(self, provider: str) -> str:
        return f"{self.public_api_url}{self.api_v1_prefix}/connections/{provider}/callback"


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
