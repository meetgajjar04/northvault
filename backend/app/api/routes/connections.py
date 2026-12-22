"""Cloud provider connections: OAuth, browsing and read-only downloads."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, Path, Query, Request, Response, status
from fastapi.responses import RedirectResponse, StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import AuthContext, get_auth_context, get_cloud_service, record_audit
from app.core.http import content_disposition
from app.db.session import get_db
from app.schemas.connections import (
    AuthorizeUrlOut,
    ConnectionListOut,
    ProviderFileOut,
    ProviderListingOut,
    ProviderListOut,
)
from app.services.cloud.service import CloudService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/connections", tags=["connections"])


@router.get("/providers", response_model=ProviderListOut)
async def list_providers(
    context: AuthContext = Depends(get_auth_context),
    service: CloudService = Depends(get_cloud_service),
) -> ProviderListOut:
    return ProviderListOut(providers=service.providers())


@router.get("", response_model=ConnectionListOut)
async def list_connections(
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
    service: CloudService = Depends(get_cloud_service),
) -> ConnectionListOut:
    return ConnectionListOut(connections=await service.list_connections(db, user_id=context.user.id))


@router.post("/{provider_id}/authorize", response_model=AuthorizeUrlOut)
async def authorize_provider(
    provider_id: str,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
    service: CloudService = Depends(get_cloud_service),
) -> AuthorizeUrlOut:
    url = await service.authorization_url(db, user_id=context.user.id, provider_id=provider_id)
    await record_audit(
        request,
        user_id=context.user.id,
        action="connection.authorization_started",
        resource_type="connection",
        metadata={"provider": provider_id},
    )
    return AuthorizeUrlOut(authorize_url=url)


@router.get("/{provider_id}/callback")
async def oauth_callback(
    provider_id: str,
    request: Request,
    # Length and content checks live in CloudService.complete_callback so a
    # malformed provider redirect always sends the browser back to the app
    # instead of producing a raw JSON validation error page.
    state: str | None = Query(default=None),
    code: str | None = Query(default=None),
    error: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
    service: CloudService = Depends(get_cloud_service),
) -> RedirectResponse:
    outcome = await service.complete_callback(
        db, provider_id=provider_id, state=state, code=code, error=error
    )
    if outcome.event:
        await record_audit(
            request,
            user_id=outcome.user_id,
            action=outcome.event,
            resource_type="connection",
            resource_id=outcome.resource_id,
            metadata={
                "provider": outcome.provider,
                "success": "status=connected" in outcome.redirect_url,
            },
        )
    return RedirectResponse(
        url=outcome.redirect_url,
        status_code=status.HTTP_302_FOUND,
        headers={"Cache-Control": "no-store"},
    )


@router.delete("/{connection_id}", status_code=status.HTTP_204_NO_CONTENT)
async def disconnect_provider(
    connection_id: str,
    request: Request,
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
    service: CloudService = Depends(get_cloud_service),
) -> Response:
    connection = await service.disconnect(db, user_id=context.user.id, connection_id=connection_id)
    await record_audit(
        request,
        user_id=context.user.id,
        action="connection.disconnected",
        resource_type="connection",
        resource_id=connection_id,
        metadata={"provider": connection.provider},
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{connection_id}/files", response_model=ProviderListingOut)
async def browse_connection(
    connection_id: str,
    folder_id: str = Query(default="", max_length=2048),
    page_token: str | None = Query(default=None, max_length=4096),
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
    service: CloudService = Depends(get_cloud_service),
) -> ProviderListingOut:
    adapter, listing = await service.list_files(
        db,
        user_id=context.user.id,
        connection_id=connection_id,
        folder_id=folder_id,
        page_token=page_token or None,
    )
    return ProviderListingOut(
        provider=adapter.id,
        connection_id=connection_id,
        folder_id=folder_id,
        items=[ProviderFileOut.model_validate(item) for item in listing.items],
        next_page_token=listing.next_page_token,
    )


@router.get("/{connection_id}/files/{file_id}/download")
async def download_cloud_file(
    request: Request,
    connection_id: str,
    file_id: str = Path(min_length=1, max_length=300),
    context: AuthContext = Depends(get_auth_context),
    db: AsyncSession = Depends(get_db),
    service: CloudService = Depends(get_cloud_service),
) -> StreamingResponse:
    adapter, stream = await service.open_download(
        db, user_id=context.user.id, connection_id=connection_id, file_id=file_id
    )
    spec = stream.spec
    headers = {
        "Content-Disposition": content_disposition(spec.filename),
        "Cache-Control": "no-store",
    }
    if spec.size is not None and spec.size >= 0:
        headers["Content-Length"] = str(spec.size)
    await record_audit(
        request,
        user_id=context.user.id,
        action="cloud.file_downloaded",
        resource_type="cloud_file",
        resource_id=connection_id,
        metadata={"provider": adapter.id, "size": spec.size},
    )
    return StreamingResponse(stream.chunks(), media_type="application/octet-stream", headers=headers)
