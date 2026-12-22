"""Google Drive provider (read-only Drive scope)."""

from __future__ import annotations

import logging
import os
import re
from urllib.parse import quote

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

_DRIVE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")
_PAGE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_~.\-=]{1,1024}$")
_FOLDER_MIME = "application/vnd.google-apps.folder"
_SHORTCUT_MIME = "application/vnd.google-apps.shortcut"
_GOOGLE_NATIVE_PREFIX = "application/vnd.google-apps."

# Google Workspace files have no binary content; they are exported instead.
_GOOGLE_EXPORTS: dict[str, tuple[str, str]] = {
    "application/vnd.google-apps.document": ("application/pdf", ".pdf"),
    "application/vnd.google-apps.spreadsheet": (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".xlsx",
    ),
    "application/vnd.google-apps.presentation": (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".pptx",
    ),
    "application/vnd.google-apps.drawing": ("image/png", ".png"),
}


def _validate_drive_id(value: str, *, field: str, allow_root: bool = False) -> str:
    if allow_root and value == "root":
        return value
    if not _DRIVE_ID_RE.fullmatch(value):
        raise ProviderError(f"Invalid Google Drive {field}.", status_code=400)
    return value


class GoogleDriveProvider(CloudProvider):
    id = "google_drive"
    name = "Google Drive"
    description = "Browse My Drive and shared drives. Google Docs, Sheets and Slides are exported on download."
    scopes = [
        "openid",
        "email",
        "profile",
        "https://www.googleapis.com/auth/drive.readonly",
    ]
    authorize_endpoint = "https://accounts.google.com/o/oauth2/v2/auth"
    token_endpoint = "https://oauth2.googleapis.com/token"
    extra_authorize_params = {
        "access_type": "offline",
        "prompt": "consent",
        "include_granted_scopes": "true",
    }
    _api_base = "https://www.googleapis.com/drive/v3/files"

    async def fetch_identity(self, access_token: str) -> ProviderIdentity:
        data = await self._api_json(
            "GET",
            "https://openidconnect.googleapis.com/v1/userinfo",
            access_token=access_token,
            params={"alt": "json"},
        )
        if not isinstance(data, dict) or not data.get("sub"):
            raise ProviderError("Google did not return an account identifier. Try connecting again.")
        name = data.get("name")
        email = data.get("email") if isinstance(data.get("email"), str) else None
        label = name if isinstance(name, str) and name else (email or "Google Drive")
        return ProviderIdentity(account_id=str(data["sub"]), label=str(label), email=email)

    async def list_files(self, access_token: str, folder_id: str, page_token: str | None) -> ProviderListing:
        folder = _validate_drive_id(folder_id or "root", field="folder", allow_root=True)
        params: dict[str, str] = {
            "q": f"'{folder}' in parents and trashed = false",
            "fields": "nextPageToken, files(id,name,mimeType,size,modifiedTime,webViewLink)",
            "pageSize": "100",
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        }
        if page_token:
            if not _PAGE_TOKEN_RE.fullmatch(page_token):
                raise ProviderError("Invalid Google Drive page token.", status_code=400)
            params["pageToken"] = page_token
        data = await self._api_json("GET", self._api_base, access_token=access_token, params=params)
        if not isinstance(data, dict):
            raise ProviderError("Google Drive returned an unexpected response.")
        raw_items = data.get("files")
        if not isinstance(raw_items, list):
            raw_items = []
        items: list[ProviderFile] = []
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            file_id = raw.get("id")
            name = raw.get("name")
            mime_type = raw.get("mimeType") or "application/octet-stream"
            if not isinstance(file_id, str) or not isinstance(name, str) or not isinstance(mime_type, str):
                continue
            is_folder = mime_type == _FOLDER_MIME
            download_mime, _ = _GOOGLE_EXPORTS.get(mime_type, (mime_type, ""))
            downloadable = (
                not is_folder
                and mime_type != _SHORTCUT_MIME
                and (not mime_type.startswith(_GOOGLE_NATIVE_PREFIX) or mime_type in _GOOGLE_EXPORTS)
            )
            size: int | None = None
            raw_size = raw.get("size")
            if isinstance(raw_size, (str, int)):
                try:
                    size = int(raw_size)
                except (TypeError, ValueError):
                    size = None
            web_url = raw.get("webViewLink") if isinstance(raw.get("webViewLink"), str) else None
            items.append(
                ProviderFile(
                    id=file_id,
                    name=name,
                    mime_type=download_mime if downloadable else mime_type,
                    size=size,
                    modified_at=parse_provider_datetime(raw.get("modifiedTime")),
                    is_folder=is_folder,
                    is_downloadable=downloadable,
                    web_url=web_url,
                )
            )
        next_token = data.get("nextPageToken") if isinstance(data.get("nextPageToken"), str) else None
        return ProviderListing(items=items, next_page_token=next_token)

    async def download_spec(self, access_token: str, file_id: str) -> ProviderDownloadSpec:
        file_id = _validate_drive_id(file_id, field="file")
        data = await self._api_json(
            "GET",
            f"{self._api_base}/{quote(file_id)}",
            access_token=access_token,
            params={"fields": "id,name,mimeType,size", "supportsAllDrives": "true"},
        )
        if not isinstance(data, dict):
            raise ProviderError("Google Drive returned an unexpected response.")
        name = data.get("name")
        mime_type = data.get("mimeType")
        if not isinstance(name, str) or not name or not isinstance(mime_type, str):
            raise ProviderError("Google Drive returned incomplete file information.")
        if mime_type == _FOLDER_MIME:
            raise ProviderError("Folders cannot be downloaded.", status_code=400)
        if mime_type == _SHORTCUT_MIME:
            raise ProviderError("Google Drive shortcuts cannot be downloaded.", status_code=400)

        export = _GOOGLE_EXPORTS.get(mime_type)
        if export is not None:
            export_mime, extension = export
            filename = f"{os.path.splitext(name)[0]}{extension}"
            return ProviderDownloadSpec(
                url=f"{self._api_base}/{quote(file_id)}/export",
                params={"mimeType": export_mime},
                filename=filename,
                content_type=export_mime,
            )
        if mime_type.startswith(_GOOGLE_NATIVE_PREFIX):
            raise ProviderError("This Google Workspace item type cannot be downloaded.", status_code=400)

        size: int | None = None
        raw_size = data.get("size")
        if isinstance(raw_size, (str, int)):
            try:
                size = int(raw_size)
            except (TypeError, ValueError):
                size = None
        return ProviderDownloadSpec(
            url=f"{self._api_base}/{quote(file_id)}",
            params={"alt": "media", "supportsAllDrives": "true"},
            filename=name,
            content_type=mime_type if mime_type else "application/octet-stream",
            size=size,
        )
