"""Account authentication, session rotation and account management."""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta

import jwt
from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import AuthContext, get_auth_context, record_audit
from app.core.config import Settings
from app.core.errors import AppError
from app.core.security import (
    REFRESH_TOKEN_TYPE,
    as_utc,
    constant_time_equals,
    create_access_token,
    create_refresh_token,
    decode_token,
    dummy_password_check,
    hash_ip,
    hash_password,
    hash_token,
    new_secret_token,
    utcnow,
    verify_password,
)
from app.db.session import get_db
from app.models import AuthSession, CloudConnection, OAuthState, User, Vault, VaultFile
from app.schemas.auth import (
    ChangePasswordRequest,
    DeleteAccountRequest,
    LoginRequest,
    RegisterRequest,
    SessionListOut,
    SessionOut,
    TokenResponse,
    UpdateProfileRequest,
    UserOut,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/auth", tags=["auth"])


# ----------------------------------------------------------------- helpers
def _user_out(user: User, vault_initialized: bool) -> UserOut:
    return UserOut(
        id=user.id,
        email=user.email,
        name=user.name,
        storage_used_bytes=user.storage_used_bytes,
        storage_quota_bytes=user.storage_quota_bytes,
        vault_initialized=vault_initialized,
        created_at=user.created_at,
    )


async def _vault_exists(db: AsyncSession, user_id: str) -> bool:
    return await db.get(Vault, user_id) is not None


def _set_refresh_cookie(response: Response, settings: Settings, token: str, expires_at: datetime) -> None:
    max_age = max(0, int((as_utc(expires_at) - utcnow()).total_seconds()))
    response.set_cookie(
        key=settings.refresh_cookie_name,
        value=token,
        max_age=max_age,
        path=settings.refresh_cookie_path,
        domain=settings.cookie_domain or None,
        secure=settings.cookie_secure,
        httponly=True,
        samesite=settings.cookie_samesite,
    )


def _set_csrf_cookie(response: Response, settings: Settings, token: str, expires_at: datetime) -> None:
    max_age = max(0, int((as_utc(expires_at) - utcnow()).total_seconds()))
    response.set_cookie(
        key=settings.csrf_cookie_name,
        value=token,
        max_age=max_age,
        path="/",
        domain=settings.cookie_domain or None,
        secure=settings.cookie_secure,
        httponly=False,  # Readable by our own JS only to echo in X-CSRF-Token.
        samesite=settings.cookie_samesite,
    )


def _clear_auth_cookies(response: Response, settings: Settings) -> None:
    common = {
        "domain": settings.cookie_domain or None,
        "secure": settings.cookie_secure,
        "samesite": settings.cookie_samesite,
    }
    response.delete_cookie(
        settings.refresh_cookie_name, path=settings.refresh_cookie_path, httponly=True, **common
    )
    response.delete_cookie(settings.csrf_cookie_name, path="/", httponly=False, **common)


def _clean_user_agent(request: Request) -> str | None:
    raw = request.headers.get("user-agent") or ""
    cleaned = "".join(ch for ch in raw if ch >= " " and ch != "\x7f").strip()
    return cleaned[:255] or None


def _new_session(
    db: AsyncSession, *, user_id: str, settings: Settings, request: Request, now: datetime
) -> tuple[AuthSession, str, str, datetime]:
    session_id = str(uuid.uuid4())
    csrf_token = new_secret_token(32)
    refresh_token, refresh_expires_at = create_refresh_token(user_id, session_id, settings)
    session = AuthSession(
        id=session_id,
        user_id=user_id,
        refresh_token_hash=hash_token(refresh_token),
        csrf_token_hash=hash_token(csrf_token),
        expires_at=refresh_expires_at,
        last_used_at=now,
        ip_hash=hash_ip(request.client.host if request.client else None, settings),
        user_agent=_clean_user_agent(request),
        created_at=now,
    )
    db.add(session)
    return session, refresh_token, csrf_token, refresh_expires_at


def _token_response(
    *,
    user: User,
    vault_initialized: bool,
    session_id: str,
    refresh_token: str,
    refresh_expires_at: datetime,
    csrf_token: str,
    settings: Settings,
    response: Response,
) -> TokenResponse:
    access_token, expires_in = create_access_token(user.id, session_id, settings)
    _set_refresh_cookie(response, settings, refresh_token, refresh_expires_at)
    _set_csrf_cookie(response, settings, csrf_token, refresh_expires_at)
    return TokenResponse(
        access_token=access_token,
        expires_in=expires_in,
        user=_user_out(user, vault_initialized),
        csrf_token=csrf_token,
    )


def _require_csrf(request: Request, session: AuthSession, settings: Settings) -> str:
    header = request.headers.get("x-csrf-token") or ""
    cookie = request.cookies.get(settings.csrf_cookie_name) or ""
    if not header or not cookie or not constant_time_equals(header, cookie):
        raise AppError(403, "csrf_failed", "Security check failed. Refresh the page and try again.")
    if not constant_time_equals(hash_token(header), session.csrf_token_hash):
        raise AppError(403, "csrf_failed", "Security check failed. Refresh the page and try again.")
    return header


# ------------------------------------------------------------------ routes
@router.post("/register", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
async def register(
    payload: RegisterRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db)
) -> TokenResponse:
    settings: Settings = request.app.state.settings
    email = str(payload.email).strip().lower()
    existing = await db.execute(select(User.id).where(User.email == email))
    if existing.scalar_one_or_none() is not None:
        raise AppError(409, "email_taken", "An account with this email already exists.")

    now = utcnow()
    user = User(
        id=str(uuid.uuid4()),
        email=email,
        name=payload.name,
        password_hash=hash_password(payload.password, settings),
        storage_used_bytes=0,
        storage_quota_bytes=settings.default_storage_quota_bytes,
        failed_login_count=0,
        last_login_at=now,
        created_at=now,
        updated_at=now,
    )
    db.add(user)
    session, refresh_token, csrf_token, refresh_expires_at = _new_session(
        db, user_id=user.id, settings=settings, request=request, now=now
    )
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise AppError(409, "email_taken", "An account with this email already exists.") from exc

    await record_audit(request, user_id=user.id, action="user.registered", resource_type="user", resource_id=user.id)
    return _token_response(
        user=user,
        vault_initialized=False,
        session_id=session.id,
        refresh_token=refresh_token,
        refresh_expires_at=refresh_expires_at,
        csrf_token=csrf_token,
        settings=settings,
        response=response,
    )


@router.post("/login", response_model=TokenResponse)
async def login(
    payload: LoginRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db)
) -> TokenResponse:
    settings: Settings = request.app.state.settings
    email = str(payload.email).strip().lower()
    result = await db.execute(select(User).where(User.email == email))
    user = result.scalar_one_or_none()
    now = utcnow()

    if user is None:
        dummy_password_check(payload.password, settings)
        raise AppError(401, "invalid_credentials", "Invalid email or password.")

    if user.locked_until is not None and as_utc(user.locked_until) > now:
        raise AppError(429, "too_many_attempts", "Too many failed attempts. Try again in a few minutes.")
    if user.locked_until is not None:
        user.locked_until = None
        user.failed_login_count = 0

    valid, needs_rehash = verify_password(payload.password, user.password_hash, settings)
    if not valid:
        user.failed_login_count = (user.failed_login_count or 0) + 1
        if user.failed_login_count >= settings.login_max_attempts:
            user.locked_until = now + timedelta(minutes=settings.login_lockout_minutes)
            user.failed_login_count = 0
        await db.commit()
        raise AppError(401, "invalid_credentials", "Invalid email or password.")

    if needs_rehash:
        user.password_hash = hash_password(payload.password, settings)
    user.failed_login_count = 0
    user.locked_until = None
    user.last_login_at = now
    user.updated_at = now
    session, refresh_token, csrf_token, refresh_expires_at = _new_session(
        db, user_id=user.id, settings=settings, request=request, now=now
    )
    await db.commit()

    await record_audit(
        request,
        user_id=user.id,
        action="user.login",
        resource_type="session",
        resource_id=session.id,
    )
    vault_initialized = await _vault_exists(db, user.id)
    return _token_response(
        user=user,
        vault_initialized=vault_initialized,
        session_id=session.id,
        refresh_token=refresh_token,
        refresh_expires_at=refresh_expires_at,
        csrf_token=csrf_token,
        settings=settings,
        response=response,
    )


@router.post("/refresh", response_model=TokenResponse)
async def refresh(request: Request, response: Response, db: AsyncSession = Depends(get_db)) -> TokenResponse:
    settings: Settings = request.app.state.settings
    raw_refresh = request.cookies.get(settings.refresh_cookie_name)
    if not raw_refresh:
        raise AppError(401, "refresh_missing", "Your session has ended. Sign in again.")

    try:
        payload = decode_token(raw_refresh, expected_type=REFRESH_TOKEN_TYPE, settings=settings)
    except jwt.PyJWTError as exc:
        raise AppError(401, "refresh_invalid", "Your session has ended. Sign in again.") from exc

    session_id = payload.get("sid")
    user_id = payload.get("sub")
    if not isinstance(session_id, str) or not isinstance(user_id, str):
        raise AppError(401, "refresh_invalid", "Your session has ended. Sign in again.")

    session = await db.get(AuthSession, session_id)
    now = utcnow()
    if session is None or session.user_id != user_id:
        raise AppError(401, "refresh_invalid", "Your session has ended. Sign in again.")
    if session.revoked_at is not None or as_utc(session.expires_at) <= now:
        raise AppError(401, "session_expired", "Your session has ended. Sign in again.")

    csrf_token = _require_csrf(request, session, settings)
    presented_hash = hash_token(raw_refresh)
    if not constant_time_equals(presented_hash, session.refresh_token_hash):
        if session.previous_refresh_hash and constant_time_equals(presented_hash, session.previous_refresh_hash):
            # A rotated refresh token was replayed: treat the whole family as compromised.
            session.revoked_at = now
            await db.commit()
            await record_audit(
                request,
                user_id=user_id,
                action="session.refresh_reuse_detected",
                resource_type="session",
                resource_id=session.id,
            )
            raise AppError(401, "refresh_reuse", "Session security check failed. Sign in again.")
        session.revoked_at = now
        await db.commit()
        raise AppError(401, "refresh_invalid", "Your session is no longer valid. Sign in again.")

    user = await db.get(User, user_id)
    if user is None:
        session.revoked_at = now
        await db.commit()
        raise AppError(401, "refresh_invalid", "Your session has ended. Sign in again.")

    new_refresh, new_expires_at = create_refresh_token(user_id, session.id, settings)
    session.previous_refresh_hash = session.refresh_token_hash
    session.refresh_token_hash = hash_token(new_refresh)
    session.expires_at = new_expires_at
    session.last_used_at = now
    await db.commit()

    # Refresh timestamps in the serialized user.
    await db.refresh(user)
    vault_initialized = await _vault_exists(db, user.id)
    return _token_response(
        user=user,
        vault_initialized=vault_initialized,
        session_id=session.id,
        refresh_token=new_refresh,
        refresh_expires_at=new_expires_at,
        csrf_token=csrf_token,
        settings=settings,
        response=response,
    )


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(request: Request, db: AsyncSession = Depends(get_db)) -> Response:
    settings: Settings = request.app.state.settings
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    raw_refresh = request.cookies.get(settings.refresh_cookie_name)
    if raw_refresh:
        try:
            payload = decode_token(raw_refresh, expected_type=REFRESH_TOKEN_TYPE, settings=settings)
        except jwt.PyJWTError:
            payload = None
        if payload is not None:
            session_id = payload.get("sid")
            session = await db.get(AuthSession, session_id) if isinstance(session_id, str) else None
            if session is not None and session.revoked_at is None:
                _require_csrf(request, session, settings)
                if not constant_time_equals(hash_token(raw_refresh), session.refresh_token_hash):
                    raise AppError(401, "invalid_refresh", "Your session is no longer valid. Sign in again.")
                session.revoked_at = utcnow()
                await db.commit()
                await record_audit(
                    request,
                    user_id=session.user_id,
                    action="user.logout",
                    resource_type="session",
                    resource_id=session.id,
                )
    _clear_auth_cookies(response, settings)
    return response


@router.get("/me", response_model=UserOut)
async def me(context: AuthContext = Depends(get_auth_context), db: AsyncSession = Depends(get_db)) -> UserOut:
    return _user_out(context.user, await _vault_exists(db, context.user.id))


@router.patch("/me", response_model=UserOut)
async def update_me(
    payload: UpdateProfileRequest,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> UserOut:
    context.user.name = payload.name
    context.user.updated_at = utcnow()
    await db.commit()
    await record_audit(
        request,
        user_id=context.user.id,
        action="user.profile_updated",
        resource_type="user",
        resource_id=context.user.id,
    )
    return _user_out(context.user, await _vault_exists(db, context.user.id))


@router.post("/change-password", status_code=status.HTTP_204_NO_CONTENT)
async def change_password(
    payload: ChangePasswordRequest,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> Response:
    settings: Settings = request.app.state.settings
    valid, _ = verify_password(payload.current_password, context.user.password_hash, settings)
    if not valid:
        raise AppError(400, "invalid_password", "Current password is incorrect.")
    if payload.new_password == payload.current_password:
        raise AppError(400, "password_unchanged", "Choose a password that is different from your current one.")
    same_as_old, _ = verify_password(payload.new_password, context.user.password_hash, settings)
    if same_as_old:
        raise AppError(400, "password_unchanged", "Choose a password that is different from your current one.")

    now = utcnow()
    context.user.password_hash = hash_password(payload.new_password, settings)
    context.user.updated_at = now
    await db.execute(
        update(AuthSession)
        .where(
            AuthSession.user_id == context.user.id,
            AuthSession.id != context.session.id,
            AuthSession.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )
    await db.commit()
    await record_audit(
        request,
        user_id=context.user.id,
        action="user.password_changed",
        resource_type="user",
        resource_id=context.user.id,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/sessions", response_model=SessionListOut)
async def list_sessions(
    context: AuthContext = Depends(get_auth_context), db: AsyncSession = Depends(get_db)
) -> SessionListOut:
    now = utcnow()
    result = await db.execute(
        select(AuthSession)
        .where(
            AuthSession.user_id == context.user.id,
            AuthSession.revoked_at.is_(None),
            AuthSession.expires_at > now,
        )
        .order_by(AuthSession.created_at.desc())
    )
    return SessionListOut(
        sessions=[
            SessionOut(
                id=row.id,
                current=row.id == context.session.id,
                created_at=row.created_at,
                last_used_at=row.last_used_at,
                expires_at=row.expires_at,
                ip_hash=row.ip_hash,
                user_agent=row.user_agent,
            )
            for row in result.scalars().all()
        ]
    )


@router.delete("/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_session(
    session_id: str,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> Response:
    settings: Settings = request.app.state.settings
    target = await db.get(AuthSession, session_id)
    if target is None or target.user_id != context.user.id:
        raise AppError(404, "session_not_found", "Session not found.")
    if target.revoked_at is None:
        target.revoked_at = utcnow()
        await db.commit()
        await record_audit(
            request,
            user_id=context.user.id,
            action="session.revoked",
            resource_type="session",
            resource_id=target.id,
        )
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    if target.id == context.session.id:
        _clear_auth_cookies(response, settings)
    return response


@router.post("/sessions/revoke-others", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_other_sessions(
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> Response:
    now = utcnow()
    result = await db.execute(
        update(AuthSession)
        .where(
            AuthSession.user_id == context.user.id,
            AuthSession.id != context.session.id,
            AuthSession.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )
    await db.commit()
    await record_audit(
        request,
        user_id=context.user.id,
        action="session.revoked_others",
        resource_type="user",
        resource_id=context.user.id,
        metadata={"count": int(result.rowcount or 0)},
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/account", status_code=status.HTTP_204_NO_CONTENT)
async def delete_account(
    payload: DeleteAccountRequest,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> Response:
    settings: Settings = request.app.state.settings
    valid, _ = verify_password(payload.password, context.user.password_hash, settings)
    if not valid:
        raise AppError(400, "invalid_password", "Password is incorrect.")

    user_id = context.user.id
    await db.execute(delete(VaultFile).where(VaultFile.user_id == user_id))
    await db.execute(delete(CloudConnection).where(CloudConnection.user_id == user_id))
    await db.execute(delete(OAuthState).where(OAuthState.user_id == user_id))
    await db.execute(delete(AuthSession).where(AuthSession.user_id == user_id))
    await db.execute(delete(Vault).where(Vault.user_id == user_id))
    await db.execute(delete(User).where(User.id == user_id))
    await db.commit()

    try:
        await request.app.state.storage.delete_user(user_id)
    except Exception:
        logger.exception("Encrypted blob cleanup failed after account deletion")
    try:
        await request.app.state.audit.delete_user(user_id)
    except Exception:
        logger.exception("Audit cleanup failed after account deletion")

    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    _clear_auth_cookies(response, settings)
    return response
