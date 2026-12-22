"""Shared FastAPI dependencies."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

import jwt
from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.errors import AppError
from app.core.security import ACCESS_TOKEN_TYPE, as_utc, decode_token, utcnow
from app.db.session import get_db
from app.models import AuthSession, User
from app.services.audit import AuditService

logger = logging.getLogger(__name__)
_bearer = HTTPBearer(auto_error=False, scheme_name="BearerAuth", description="Short-lived access token")


@dataclass(slots=True)
class AuthContext:
    user: User
    session: AuthSession


async def get_auth_context(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
    db: AsyncSession = Depends(get_db),
) -> AuthContext:
    unauthorized = AppError(
        401,
        "invalid_token",
        "Authentication required.",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise unauthorized

    settings = request.app.state.settings
    try:
        payload = decode_token(credentials.credentials, expected_type=ACCESS_TOKEN_TYPE, settings=settings)
    except jwt.PyJWTError as exc:
        raise AppError(
            401,
            "invalid_token",
            "Your session has expired. Sign in again.",
            headers={"WWW-Authenticate": 'Bearer error="invalid_token"'},
        ) from exc

    session_id = payload.get("sid")
    user_id = payload.get("sub")
    if not isinstance(session_id, str) or not isinstance(user_id, str):
        raise unauthorized

    session = await db.get(AuthSession, session_id)
    if (
        session is None
        or session.user_id != user_id
        or session.revoked_at is not None
        or as_utc(session.expires_at) <= utcnow()
    ):
        raise unauthorized

    user = await db.get(User, user_id)
    if user is None:
        raise unauthorized
    return AuthContext(user=user, session=session)


async def get_current_user(context: AuthContext = Depends(get_auth_context)) -> User:
    return context.user


def get_audit(request: Request) -> AuditService:
    return request.app.state.audit


def get_cloud_service(request: Request) -> Any:
    return request.app.state.cloud_service


async def record_audit(
    request: Request,
    *,
    user_id: str | None,
    action: str,
    resource_type: str | None = None,
    resource_id: str | None = None,
    metadata: dict[str, Any] | None = None,
) -> None:
    """Write an audit event without letting an audit outage break the request."""
    if not user_id:
        return
    try:
        await get_audit(request).log(
            user_id=user_id,
            action=action,
            resource_type=resource_type,
            resource_id=resource_id,
            metadata=metadata or {},
            ip_address=request.client.host if request.client else None,
            user_agent=request.headers.get("user-agent"),
        )
    except Exception:
        logger.exception("Audit event %s could not be recorded", action)
