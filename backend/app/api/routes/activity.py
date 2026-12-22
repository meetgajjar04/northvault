"""Per-user audit trail from MongoDB."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, Query, Request

from app.api.deps import AuthContext, get_auth_context
from app.core.errors import AppError
from app.db.session import get_db  # noqa: F401  (kept for dependency parity)
from app.schemas.activity import ActivityEventOut, ActivityListOut

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/activity", tags=["activity"])


@router.get("", response_model=ActivityListOut)
async def list_activity(
    request: Request,
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=100_000),
    context: AuthContext = Depends(get_auth_context),
) -> ActivityListOut:
    try:
        events, total = await request.app.state.audit.list_events(
            user_id=context.user.id, limit=limit, offset=offset
        )
    except Exception as exc:
        logger.exception("Activity feed query failed")
        raise AppError(503, "audit_unavailable", "The activity feed is temporarily unavailable.") from exc
    return ActivityListOut(
        items=[ActivityEventOut.model_validate(event) for event in events],
        total=total,
        limit=limit,
        offset=offset,
    )
