"""Test configuration.

Environment variables are set before importing ``app.main`` because the module
creates the production ASGI app at import time (``uvicorn app.main:app``).
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet

os.environ.setdefault("ENVIRONMENT", "test")
os.environ.setdefault("SECRET_KEY", "test-only-secret-key-0123456789-abcdefghijklmnopqrstuvwxyz")
os.environ.setdefault("TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode("ascii"))
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./test-bootstrap.db")
os.environ.setdefault("STORAGE_DIR", "./var/test-bootstrap-storage")
os.environ.setdefault("ALLOWED_HOSTS", "testserver,localhost,127.0.0.1")

# noqa: E402
import pytest
import pytest_asyncio
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from app.core.config import Settings
from app.core.security import utcnow
from app.main import create_app
from app.services.audit import AuditService


class FakeAuditService:
    """In-memory AuditService used by every API test."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.started = False
        self._sequence = 0

    async def startup(self) -> None:
        self.started = True

    async def close(self) -> None:
        self.started = False

    async def ping(self) -> bool:
        return True

    async def log(
        self,
        *,
        user_id: str,
        action: str,
        resource_type: str | None = None,
        resource_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        ip_address: str | None = None,
        user_agent: str | None = None,
    ) -> None:
        self._sequence += 1
        now = utcnow()
        self.events.append(
            {
                "id": str(self._sequence),
                "user_id": user_id,
                "action": action,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "metadata": metadata or {},
                "ip_hash": f"ip-{self._sequence}" if ip_address else None,
                "user_agent": user_agent,
                "created_at": now,
                "expires_at": now + timedelta(days=30),
            }
        )

    async def list_events(self, *, user_id: str, limit: int, offset: int) -> tuple[list[dict[str, Any]], int]:
        matching = sorted(
            (event for event in self.events if event["user_id"] == user_id),
            key=lambda event: event["created_at"],
            reverse=True,
        )
        page = matching[offset : offset + limit]
        items = [
            {key: value for key, value in event.items() if key not in {"user_id", "expires_at", "user_agent"}}
            for event in page
        ]
        return items, len(matching)

    async def delete_user(self, user_id: str) -> None:
        self.events = [event for event in self.events if event["user_id"] != user_id]

    def actions(self, user_id: str | None = None) -> list[str]:
        return [event["action"] for event in self.events if user_id is None or event["user_id"] == user_id]


def make_settings(tmp_path: Path, **overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "environment": "test",
        "secret_key": "unit-test-secret-key-0123456789-abcdefghijklmnopqrstuvwxyz",
        "token_encryption_key": Fernet.generate_key().decode("ascii"),
        "database_url": f"sqlite+aiosqlite:///{(tmp_path / 'test.db').as_posix()}",
        "mongo_url": "mongodb://127.0.0.1:27017",
        "mongo_db": "northvault_test",
        "storage_dir": str(tmp_path / "storage"),
        "cors_origins": "http://localhost:3000",
        "allowed_hosts": "testserver,localhost,127.0.0.1",
        "public_api_url": "http://localhost:8000",
        "frontend_url": "http://localhost:3000",
        "cookie_secure": False,
        "cookie_samesite": "lax",
        "auto_create_tables": True,
        "password_memory_cost": 8192,
        "password_time_cost": 1,
        "password_parallelism": 1,
        "login_max_attempts": 3,
        "login_lockout_minutes": 15,
        "max_upload_mb": 5,
        "default_storage_quota_mb": 10,
        "access_token_minutes": 15,
        "refresh_token_days": 14,
    }
    values.update(overrides)
    return Settings(_env_file=None, **values)  # type: ignore[arg-type]


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return make_settings(tmp_path)


@pytest.fixture
def audit() -> FakeAuditService:
    return FakeAuditService()


@pytest_asyncio.fixture
async def app(settings: Settings, audit: FakeAuditService):
    application = create_app(settings, audit=audit)
    async with LifespanManager(application):
        yield application


@pytest_asyncio.fixture
async def client(app, settings: Settings):
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://testserver",
        headers={"Origin": "http://localhost:3000"},
    ) as async_client:
        yield async_client


@pytest.fixture
def user_payload() -> dict[str, str]:
    return {
        "name": "Ada Lovelace",
        "email": "ada@example.com",
        "password": "Correct-Horse-7-Battery!",
    }


async def register_and_get_tokens(async_client: AsyncClient, payload: dict[str, str]) -> dict[str, Any]:
    response = await async_client.post("/api/v1/auth/register", json=payload)
    assert response.status_code == 201, response.text
    data = response.json()
    headers = {"Authorization": f"Bearer {data['access_token']}"}
    return {"tokens": data, "headers": headers, "cookies": dict(async_client.cookies)}


__all__ = [
    "AuditService",
    "FakeAuditService",
    "register_and_get_tokens",
    "datetime",
    "timezone",
]
