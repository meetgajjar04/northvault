"""Encrypted vault file endpoints.

Uploads and downloads are raw ciphertext (application/octet-stream). The file
name, MIME type, keys and IVs live in the client-encrypted envelope; the
server only validates envelope shape and byte lengths.
"""

from __future__ import annotations

import json
import logging

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import StreamingResponse
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import AuthContext, get_auth_context, record_audit
from app.core.config import Settings
from app.core.errors import AppError
from app.core.http import content_disposition
from app.core.security import utcnow
from app.core.validators import decode_b64url, encode_b64url
from app.db.session import get_db
from app.models import User, VaultFile
from app.schemas.files import (
    FileEnvelope,
    FileListOut,
    FileOut,
    FileRenameRequest,
    StorageUsage,
)
from app.services.storage import StorageError, StorageObjectMissing, StorageTooLarge

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/files", tags=["files"])

# AES-GCM appends a 16-byte authentication tag to the ciphertext.
GCM_TAG_BYTES = 16
MAX_ENVELOPE_HEADER_CHARS = 8192


def _parse_envelope_header(request: Request) -> FileEnvelope:
    raw_header = request.headers.get("x-vault-envelope")
    if not raw_header:
        raise AppError(400, "missing_envelope", "The encrypted file envelope is missing.")
    try:
        raw = decode_b64url(raw_header, "X-Vault-Envelope", max_chars=MAX_ENVELOPE_HEADER_CHARS)
        data = json.loads(raw.decode("utf-8"))
        return FileEnvelope.model_validate(data)
    except (ValueError, UnicodeDecodeError, ValidationError) as exc:
        raise AppError(422, "invalid_envelope", "The encrypted file envelope is invalid.") from exc


def _envelope_header(envelope: dict) -> str:
    return encode_b64url(json.dumps(envelope, separators=(",", ":"), sort_keys=True).encode("utf-8"))


async def _get_owned_file(db: AsyncSession, *, user_id: str, file_id: str) -> VaultFile:
    result = await db.execute(
        select(VaultFile).where(VaultFile.id == file_id, VaultFile.user_id == user_id)
    )
    file = result.scalar_one_or_none()
    if file is None:
        # Same response for "does not exist" and "belongs to someone else".
        raise AppError(404, "file_not_found", "File not found.")
    return file


async def _safe_delete_blob(request: Request, storage_key: str) -> None:
    try:
        await request.app.state.storage.delete(storage_key)
    except Exception:
        logger.exception("Could not remove encrypted blob %s", storage_key)


@router.get("", response_model=FileListOut)
async def list_files(
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=100_000),
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> FileListOut:
    user_id = context.user.id
    total_result = await db.execute(
        select(func.count()).select_from(VaultFile).where(VaultFile.user_id == user_id)
    )
    total = int(total_result.scalar_one())
    result = await db.execute(
        select(VaultFile)
        .where(VaultFile.user_id == user_id)
        .order_by(VaultFile.created_at.desc(), VaultFile.id.desc())
        .limit(limit)
        .offset(offset)
    )
    items = [FileOut.model_validate(row) for row in result.scalars().all()]
    return FileListOut(
        items=items,
        total=total,
        limit=limit,
        offset=offset,
        storage=StorageUsage(
            used_bytes=context.user.storage_used_bytes,
            quota_bytes=context.user.storage_quota_bytes,
        ),
    )


@router.post("", response_model=FileOut, status_code=status.HTTP_201_CREATED)
async def upload_file(
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> FileOut:
    settings: Settings = request.app.state.settings
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type != "application/octet-stream":
        raise AppError(415, "unsupported_media_type", "Uploads must be sent as application/octet-stream.")
    envelope = _parse_envelope_header(request)

    max_ciphertext = settings.max_upload_bytes + GCM_TAG_BYTES
    too_large = AppError(
        413,
        "file_too_large",
        f"Files can be at most {settings.max_upload_mb} MB.",
    )
    raw_length = request.headers.get("content-length")
    if raw_length is not None:
        try:
            declared_length = int(raw_length)
        except ValueError as exc:
            raise AppError(400, "invalid_content_length", "Invalid Content-Length header.") from exc
        if declared_length < GCM_TAG_BYTES:
            raise AppError(400, "invalid_ciphertext", "The encrypted payload is too short.")
        if declared_length > max_ciphertext:
            raise too_large

    storage = request.app.state.storage
    storage_key = storage.new_key(context.user.id)
    committed = False
    try:
        try:
            size = await storage.save(request.stream(), storage_key, max_ciphertext)
        except StorageTooLarge as exc:
            raise too_large from exc
        except StorageError as exc:
            logger.exception("Encrypted blob write failed")
            raise AppError(500, "storage_error", "The file could not be stored. Try again.") from exc

        if size < GCM_TAG_BYTES:
            raise AppError(400, "invalid_ciphertext", "The encrypted payload is too short.")

        now = utcnow()
        locked_result = await db.execute(select(User).where(User.id == context.user.id).with_for_update())
        locked_user = locked_result.scalar_one()
        if locked_user.storage_used_bytes + size > locked_user.storage_quota_bytes:
            raise AppError(
                413,
                "quota_exceeded",
                "This upload would exceed your storage quota. Delete files or contact support for more space.",
            )

        file = VaultFile(
            user_id=context.user.id,
            storage_key=storage_key,
            ciphertext_size=size,
            envelope=envelope.model_dump(mode="json"),
            created_at=now,
            updated_at=now,
        )
        db.add(file)
        locked_user.storage_used_bytes += size
        locked_user.updated_at = now
        await db.flush()
        await db.commit()
        committed = True
    except BaseException:
        if not committed:
            await db.rollback()
            await _safe_delete_blob(request, storage_key)
        raise

    await record_audit(
        request,
        user_id=context.user.id,
        action="file.uploaded",
        resource_type="file",
        resource_id=file.id,
        metadata={"ciphertext_size": size},
    )
    return FileOut.model_validate(file)


@router.get("/{file_id}", response_model=FileOut)
async def get_file(
    file_id: str,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> FileOut:
    return FileOut.model_validate(await _get_owned_file(db, user_id=context.user.id, file_id=file_id))


@router.get("/{file_id}/download")
async def download_file(
    request: Request,
    file_id: str,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    file = await _get_owned_file(db, user_id=context.user.id, file_id=file_id)
    storage = request.app.state.storage
    try:
        actual_size = await storage.size(file.storage_key)
    except StorageObjectMissing as exc:
        logger.error("Encrypted blob missing for file %s", file.id)
        raise AppError(404, "file_unavailable", "The encrypted file data is unavailable.") from exc
    if actual_size != file.ciphertext_size:
        logger.error(
            "Encrypted blob size mismatch for file %s (expected %s, found %s)",
            file.id,
            file.ciphertext_size,
            actual_size,
        )
        raise AppError(409, "file_corrupted", "The stored file failed an integrity check.")

    headers = {
        "Content-Disposition": content_disposition("encrypted-file.nv"),
        "X-Vault-Envelope": _envelope_header(file.envelope),
        "Content-Length": str(actual_size),
        "Cache-Control": "no-store",
    }
    await record_audit(
        request,
        user_id=context.user.id,
        action="file.downloaded",
        resource_type="file",
        resource_id=file.id,
        metadata={"ciphertext_size": file.ciphertext_size},
    )
    return StreamingResponse(
        storage.open_chunks(file.storage_key),
        media_type="application/octet-stream",
        headers=headers,
    )


@router.patch("/{file_id}", response_model=FileOut)
async def rename_file(
    file_id: str,
    payload: FileRenameRequest,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> FileOut:
    file = await _get_owned_file(db, user_id=context.user.id, file_id=file_id)
    updated_envelope = dict(file.envelope)
    updated_envelope["metadata_iv"] = payload.metadata_iv
    updated_envelope["metadata_ct"] = payload.metadata_ct
    try:
        validated = FileEnvelope.model_validate(updated_envelope)
    except ValidationError as exc:
        raise AppError(422, "invalid_envelope", "The encrypted metadata is invalid.") from exc

    file.envelope = validated.model_dump(mode="json")
    file.updated_at = utcnow()
    await db.commit()
    await record_audit(
        request,
        user_id=context.user.id,
        action="file.renamed",
        resource_type="file",
        resource_id=file.id,
    )
    return FileOut.model_validate(file)


@router.delete("/{file_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_file(
    file_id: str,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
) -> Response:
    file = await _get_owned_file(db, user_id=context.user.id, file_id=file_id)
    storage_key = file.storage_key
    size = file.ciphertext_size
    locked_result = await db.execute(select(User).where(User.id == context.user.id).with_for_update())
    locked_user = locked_result.scalar_one()
    await db.delete(file)
    locked_user.storage_used_bytes = max(0, locked_user.storage_used_bytes - size)
    locked_user.updated_at = utcnow()
    await db.commit()

    await _safe_delete_blob(request, storage_key)
    await record_audit(
        request,
        user_id=context.user.id,
        action="file.deleted",
        resource_type="file",
        resource_id=file_id,
        metadata={"ciphertext_size": size},
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
