"""Microsoft OneDrive provider via Microsoft Graph (Files.Read + User.Read)."""

from __future__ import annotations

import logging
import re
from urllib.parse import parse_qs, quote, urlsplit

from app.core.errors import ProviderError
from app.services.cloud.base import (
    CloudProvider,
    ProviderDownloadSpec,
    ProviderFile,
    ProviderIdentity,
    ProviderListing,
    parse_provider_datetime,
)

logger = logging.getLogger(__name__)

_GRAPH_BASE = "https://graph.microsoft.com/v1.0"
_ITEM_ID_RE = re.compile(r"^[A-Za-z0-9!_\-]{1,200}$")
_TENANT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.\-]{0,252}$")
_PAGE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_~.\-!=*'()$+,/:@]{1,2048}$")


def _validate_item_id(value: str, *, field: str, allow_root: bool = False) -> str:
    if allow_root and value == "root":
        return value
    if not _ITEM_ID_RE.fullmatch(value):
        raise ProviderError(f"Invalid OneDrive {field}.", status_code=400)
    return value


class OneDriveProvider(CloudProvider):
    id = "onedrive"
    name = "OneDrive"
    description = "Browse your OneDrive files and folders using a read-only Microsoft Graph connection."
    scopes = ["openid", "profile", "email", "offline_access", "User.Read", "Files.Read"]
    authorize_endpoint = ""
    token_endpoint = ""
    extra_authorize_params = {"response_mode": "query"}

    def __init__(self, *, tenant: str = "common", **kwargs: str) -> None:
        super().__init__(**kwargs)  # type: ignore[arg-type]
        tenant = tenant.strip() or "common"
        if not _TENANT_RE.fullmatch(tenant) or ".." in tenant:
            raise ValueError("Invalid Microsoft tenant")
        self.tenant = tenant
        authority = f"https://login.microsoftonline.com/{quote(tenant, safe='')}/oauth2/v2.0"
        self.authorize_endpoint = f"{authority}/authorize"
        self.token_endpoint = f"{authority}/token"

    async def fetch_identity(self, access_token: str) -> ProviderIdentity:
        data = await self._api_json(
            "GET",
            f"{_GRAPH_BASE}/me",
            access_token=access_token,
            params={"$select": "id,displayName,userPrincipalName,mail"},
        )
        if not isinstance(data, dict) or not data.get("id"):
            raise ProviderError("Microsoft did not return an account identifier. Try connecting again.")
        mail = data.get("mail") if isinstance(data.get("mail"), str) else None
        upn = data.get("userPrincipalName") if isinstance(data.get("userPrincipalName"), str) else None
        email = mail or (upn if upn and "@" in upn else None)
        display_name = data.get("displayName") if isinstance(data.get("displayName"), str) else None
        label = display_name or email or "OneDrive"
        return ProviderIdentity(account_id=str(data["id"]), label=label, email=email)

    async def list_files(self, access_token: str, folder_id: str, page_token: str | None) -> ProviderListing:
        if folder_id in ("", "root"):
            url = f"{_GRAPH_BASE}/me/drive/root/children"
        else:
            item_id = _validate_item_id(folder_id, field="folder")
            url = f"{_GRAPH_BASE}/me/drive/items/{quote(item_id, safe='')}/children"
        params: dict[str, str] = {
            "$top": "100",
            "$select": "id,name,size,lastModifiedDateTime,file,folder,webUrl",
        }
        if page_token:
            if not _PAGE_TOKEN_RE.fullmatch(page_token):
                raise ProviderError("Invalid OneDrive page token.", status_code=400)
            params["$skiptoken"] = page_token
        data = await self._api_json("GET", url, access_token=access_token, params=params)
        if not isinstance(data, dict):
            raise ProviderError("OneDrive returned an unexpected response.")
        raw_items = data.get("value")
        if not isinstance(raw_items, list):
            raw_items = []
        items: list[ProviderFile] = []
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            item_id = raw.get("id")
            name = raw.get("name")
            if not isinstance(item_id, str) or not isinstance(name, str):
                continue
            folder = raw.get("folder") if isinstance(raw.get("folder"), dict) else None
            file_info = raw.get("file") if isinstance(raw.get("file"), dict) else None
            is_folder = folder is not None
            mime_type = "inode/directory"
            if not is_folder:
                candidate = file_info.get("mimeType") if file_info else None
                mime_type = candidate if isinstance(candidate, str) and candidate else "application/octet-stream"
            raw_size = raw.get("size")
            size = int(raw_size) if isinstance(raw_size, (int, float)) and not is_folder else None
            web_url = raw.get("webUrl") if isinstance(raw.get("webUrl"), str) else None
            items.append(
                ProviderFile(
                    id=item_id,
                    name=name,
                    mime_type=mime_type,
                    size=size,
                    modified_at=parse_provider_datetime(raw.get("lastModifiedDateTime")),
                    is_folder=is_folder,
                    is_downloadable=not is_folder,
                    web_url=web_url,
                )
            )
        next_token: str | None = None
        next_link = data.get("@odata.nextLink")
        if isinstance(next_link, str) and next_link:
            try:
                parsed = urlsplit(next_link)
                query = parse_qs(parsed.query)
            except ValueError:
                query = {}
            for key, values in query.items():
                if key.lower() == "$skiptoken" and values and _PAGE_TOKEN_RE.fullmatch(values[0]):
                    next_token = values[0]
                    break
        return ProviderListing(items=items, next_page_token=next_token)

    async def download_spec(self, access_token: str, file_id: str) -> ProviderDownloadSpec:
        item_id = _validate_item_id(file_id, field="file")
        quoted = quote(item_id, safe="")
        data = await self._api_json(
            "GET",
            f"{_GRAPH_BASE}/me/drive/items/{quoted}",
            access_token=access_token,
            params={"$select": "id,name,size,file,folder"},
        )
        if not isinstance(data, dict):
            raise ProviderError("OneDrive returned an unexpected response.")
        if isinstance(data.get("folder"), dict):
            raise ProviderError("Folders cannot be downloaded.", status_code=400)
        name = data.get("name")
        if not isinstance(name, str) or not name:
            raise ProviderError("OneDrive returned incomplete file information.")
        file_info = data.get("file") if isinstance(data.get("file"), dict) else {}
        mime_type = file_info.get("mimeType") if isinstance(file_info, dict) else None
        raw_size = data.get("size")
        size = int(raw_size) if isinstance(raw_size, (int, float)) else None
        return ProviderDownloadSpec(
            url=f"{_GRAPH_BASE}/me/drive/items/{quoted}/content",
            filename=name,
            content_type=mime_type if isinstance(mime_type, str) and mime_type else "application/octet-stream",
            size=size,
        )
