"""Vault key envelope storage. Passphrases and vault keys never reach the server."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import AuthContext, get_auth_context, record_audit
from app.core.config import Settings
from app.core.errors import AppError
from app.core.security import utcnow, verify_password
from app.db.session import get_db
from app.models import Vault
from app.schemas.vault import VaultInitializeRequest, VaultOut, VaultRewrapRequest

router = APIRouter(prefix="/vault", tags=["vault"])


def _vault_out(vault: Vault | None) -> VaultOut:
    if vault is None:
        return VaultOut(initialized=False)
    return VaultOut(
        initialized=True,
        kdf_algorithm=vault.kdf_algorithm,
        kdf_salt=vault.kdf_salt,
        kdf_iterations=vault.kdf_iterations,
        wrap_algorithm=vault.wrap_algorithm,
        wrapped_key=vault.wrapped_key,
        wrap_iv=vault.wrap_iv,
        updated_at=vault.updated_at.isoformat(),
    )


@router.get("", response_model=VaultOut)
async def get_vault(
    context: AuthContext = Depends(get_auth_context), db: AsyncSession = Depends(get_db)
) -> VaultOut:
    return _vault_out(await db.get(Vault, context.user.id))


@router.post("/initialize", response_model=VaultOut, status_code=status.HTTP_201_CREATED)
async def initialize_vault(
    payload: VaultInitializeRequest,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> VaultOut:
    if await db.get(Vault, context.user.id) is not None:
        raise AppError(409, "vault_exists", "Your vault is already initialized.")
    now = utcnow()
    vault = Vault(
        user_id=context.user.id,
        kdf_algorithm=payload.kdf_algorithm,
        kdf_salt=payload.kdf_salt,
        kdf_iterations=payload.kdf_iterations,
        wrap_algorithm=payload.wrap_algorithm,
        wrapped_key=payload.wrapped_key,
        wrap_iv=payload.wrap_iv,
        created_at=now,
        updated_at=now,
    )
    db.add(vault)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise AppError(409, "vault_exists", "Your vault is already initialized.") from exc
    await db.refresh(vault)
    await record_audit(
        request,
        user_id=context.user.id,
        action="vault.initialized",
        resource_type="vault",
        resource_id=context.user.id,
    )
    return _vault_out(vault)


@router.put("", response_model=VaultOut)
async def rewrap_vault(
    payload: VaultRewrapRequest,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> VaultOut:
    settings: Settings = request.app.state.settings
    vault = await db.get(Vault, context.user.id)
    if vault is None:
        raise AppError(404, "vault_not_initialized", "Set up your vault before changing its passphrase.")
    valid, _ = verify_password(payload.current_password, context.user.password_hash, settings)
    if not valid:
        raise AppError(400, "invalid_password", "Account password is incorrect.")

    vault.kdf_algorithm = payload.kdf_algorithm
    vault.kdf_salt = payload.kdf_salt
    vault.kdf_iterations = payload.kdf_iterations
    vault.wrap_algorithm = payload.wrap_algorithm
    vault.wrapped_key = payload.wrapped_key
    vault.wrap_iv = payload.wrap_iv
    vault.updated_at = utcnow()
    await db.commit()
    await db.refresh(vault)
    await record_audit(
        request,
        user_id=context.user.id,
        action="vault.key_rotated",
        resource_type="vault",
        resource_id=context.user.id,
    )
    return _vault_out(vault)
