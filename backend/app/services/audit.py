"""Audit trail backed by MongoDB (append-only activity events)."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Any, Protocol

from motor.motor_asyncio import AsyncIOMotorClient, AsyncIOMotorCollection, AsyncIOMotorDatabase

from app.core.config import Settings
from app.core.security import hash_ip, utcnow

logger = logging.getLogger(__name__)


class AuditService(Protocol):
    async def startup(self) -> None: ...

    async def close(self) -> None: ...

    async def ping(self) -> bool: ...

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
    ) -> None: ...

    async def list_events(self, *, user_id: str, limit: int, offset: int) -> tuple[list[dict[str, Any]], int]: ...

    async def delete_user(self, user_id: str) -> None: ...


class MongoAuditService:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._client: AsyncIOMotorClient[Any] | None = None
        self._db: AsyncIOMotorDatabase[Any] | None = None
        self._events: AsyncIOMotorCollection[Any] | None = None

    async def startup(self) -> None:
        client: AsyncIOMotorClient[Any] = AsyncIOMotorClient(
            self._settings.mongo_url,
            serverSelectionTimeoutMS=5000,
            connectTimeoutMS=5000,
            tz_aware=True,
            appname="northvault-api",
        )
        db = client[self._settings.mongo_db]
        try:
            await client.admin.command("ping")
            events = db["activity_events"]
            await events.create_index([("user_id", 1), ("created_at", -1)], name="ix_activity_user_created")
            await events.create_index("expires_at", expireAfterSeconds=0, name="ttl_activity_expiry")
        except Exception:
            client.close()
            raise
        self._client = client
        self._db = db
        self._events = events
        logger.info("Connected to MongoDB audit database %r", self._settings.mongo_db)

    async def close(self) -> None:
        if self._client is not None:
            self._client.close()
        self._client = None
        self._db = None
        self._events = None

    def _collection(self) -> AsyncIOMotorCollection[Any]:
        if self._events is None:
            raise RuntimeError("Audit service is not started")
        return self._events

    async def ping(self) -> bool:
        if self._client is None:
            return False
        try:
            await self._client.admin.command("ping")
            return True
        except Exception:
            return False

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
        now = utcnow()
        document = {
            "user_id": user_id,
            "action": action,
            "resource_type": resource_type,
            "resource_id": resource_id,
            "metadata": metadata or {},
            "ip_hash": hash_ip(ip_address, self._settings),
            "user_agent": (user_agent or "")[:255] or None,
            "created_at": now,
            "expires_at": now + timedelta(days=self._settings.audit_retention_days),
        }
        await self._collection().insert_one(document)

    async def list_events(self, *, user_id: str, limit: int, offset: int) -> tuple[list[dict[str, Any]], int]:
        collection = self._collection()
        query = {"user_id": user_id}
        total = await collection.count_documents(query)
        cursor = (
            collection.find(
                query,
                {
                    "_id": 1,
                    "action": 1,
                    "resource_type": 1,
                    "resource_id": 1,
                    "metadata": 1,
                    "ip_hash": 1,
                    "created_at": 1,
                },
            )
            .sort("created_at", -1)
            .skip(offset)
            .limit(limit)
        )
        items: list[dict[str, Any]] = []
        async for document in cursor:
            items.append(
                {
                    "id": str(document["_id"]),
                    "action": document.get("action", "unknown"),
                    "resource_type": document.get("resource_type"),
                    "resource_id": document.get("resource_id"),
                    "metadata": document.get("metadata") or {},
                    "ip_hash": document.get("ip_hash"),
                    "created_at": document.get("created_at") or utcnow(),
                }
            )
        return items, int(total)

    async def delete_user(self, user_id: str) -> None:
        await self._collection().delete_many({"user_id": user_id})


class MemoryAuditService:
    """In-process audit log for local development (``AUDIT_BACKEND=memory``).

    Lets the app run without MongoDB when testing locally. Events live only for
    the lifetime of the process and are pruned with the same retention window.
    Production settings validation rejects this backend.
    """

    _PUBLIC_FIELDS = ("id", "action", "resource_type", "resource_id", "metadata", "ip_hash", "created_at")

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._events: list[dict[str, Any]] = []
        self._sequence = 0

    async def startup(self) -> None:
        logger.warning("AUDIT_BACKEND=memory: audit events are kept in process memory only")

    async def close(self) -> None:
        self._events.clear()

    async def ping(self) -> bool:
        return True

    def _prune(self, now: datetime) -> None:
        self._events = [event for event in self._events if event["expires_at"] > now]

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
        now = utcnow()
        self._prune(now)
        self._sequence += 1
        self._events.append(
            {
                "seq": self._sequence,
                "id": f"mem-{self._sequence}",
                "user_id": user_id,
                "action": action,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "metadata": metadata or {},
                "ip_hash": hash_ip(ip_address, self._settings),
                "user_agent": (user_agent or "")[:255] or None,
                "created_at": now,
                "expires_at": now + timedelta(days=self._settings.audit_retention_days),
            }
        )

    async def list_events(self, *, user_id: str, limit: int, offset: int) -> tuple[list[dict[str, Any]], int]:
        now = utcnow()
        self._prune(now)
        matching = sorted(
            (event for event in self._events if event["user_id"] == user_id),
            key=lambda event: (event["created_at"], event["seq"]),
            reverse=True,
        )
        page = matching[offset : offset + limit]
        items = [{field: event[field] for field in self._PUBLIC_FIELDS} for event in page]
        return items, len(matching)

    async def delete_user(self, user_id: str) -> None:
        self._events = [event for event in self._events if event["user_id"] != user_id]
