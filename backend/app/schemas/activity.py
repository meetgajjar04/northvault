from __future__ import annotations

from typing import Any

from pydantic import BaseModel

from app.schemas.common import UtcDatetime


class ActivityEventOut(BaseModel):
    id: str
    action: str
    resource_type: str | None = None
    resource_id: str | None = None
    metadata: dict[str, Any] = {}
    ip_hash: str | None = None
    created_at: UtcDatetime


class ActivityListOut(BaseModel):
    items: list[ActivityEventOut]
    total: int
    limit: int
    offset: int
