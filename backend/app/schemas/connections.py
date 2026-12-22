from __future__ import annotations

from pydantic import BaseModel, ConfigDict

from app.schemas.common import UtcDatetime


class ProviderOut(BaseModel):
    id: str
    name: str
    description: str
    configured: bool
    scopes: list[str]


class ConnectionOut(BaseModel):
    id: str
    provider: str
    provider_name: str
    account_label: str
    account_email: str | None = None
    status: str
    last_synced_at: UtcDatetime | None = None
    created_at: UtcDatetime
    updated_at: UtcDatetime


class AuthorizeUrlOut(BaseModel):
    authorize_url: str


class ProviderFileOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    mime_type: str
    size: int | None = None
    modified_at: UtcDatetime | None = None
    is_folder: bool = False
    is_downloadable: bool = True
    web_url: str | None = None


class ProviderListingOut(BaseModel):
    provider: str
    connection_id: str
    folder_id: str
    items: list[ProviderFileOut]
    next_page_token: str | None = None


class ConnectionListOut(BaseModel):
    connections: list[ConnectionOut]


class ProviderListOut(BaseModel):
    providers: list[ProviderOut]
