"""Dropbox provider (read-only scopes)."""

from __future__ import annotations

import json
import logging
import mimetypes
import re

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

_DROPBOX_FILE_ID_RE = re.compile(r"^id:[A-Za-z0-9_\-]{1,200}$")
_TOO_LONG = 4096


def _validate_folder(folder_id: str) -> str:
    if folder_id == "":
        return ""
    if len(folder_id) > 2048 or "\x00" in folder_id or not folder_id.startswith("/"):
        raise ProviderError("Invalid Dropbox folder.", status_code=400)
    return folder_id


def _validate_page_token(page_token: str) -> str:
    if not page_token or len(page_token) > _TOO_LONG or "\x00" in page_token:
        raise ProviderError("Invalid Dropbox page token.", status_code=400)
    return page_token


class DropboxProvider(CloudProvider):
    id = "dropbox"
    name = "Dropbox"
    description = "Browse folders and download files from your Dropbox account."
    scopes = ["account_info.read", "files.metadata.read", "files.content.read"]
    authorize_endpoint = "https://www.dropbox.com/oauth2/authorize"
    token_endpoint = "https://api.dropboxapi.com/oauth2/token"
    extra_authorize_params = {"token_access_type": "offline"}
    _api_base = "https://api.dropboxapi.com/2"

    async def fetch_identity(self, access_token: str) -> ProviderIdentity:
        data = await self._api_json(
            "POST", f"{self._api_base}/users/get_current_account", access_token=access_token
        )
        if not isinstance(data, dict) or not data.get("account_id"):
            raise ProviderError("Dropbox did not return an account identifier. Try connecting again.")
        email = data.get("email") if isinstance(data.get("email"), str) else None
        name_info = data.get("name") if isinstance(data.get("name"), dict) else {}
        display_name = name_info.get("display_name") if isinstance(name_info, dict) else None
        label = display_name if isinstance(display_name, str) and display_name else (email or "Dropbox")
        return ProviderIdentity(account_id=str(data["account_id"]), label=label, email=email)

    async def list_files(self, access_token: str, folder_id: str, page_token: str | None) -> ProviderListing:
        if page_token:
            body = {"cursor": _validate_page_token(page_token)}
            data = await self._api_json(
                "POST",
                f"{self._api_base}/files/list_folder/continue",
                access_token=access_token,
                json_body=body,
            )
        else:
            body = {
                "path": _validate_folder(folder_id),
                "recursive": False,
                "limit": 100,
                "include_deleted": False,
                "include_non_downloadable_files": False,
            }
            data = await self._api_json(
                "POST",
                f"{self._api_base}/files/list_folder",
                access_token=access_token,
                json_body=body,
            )
        if not isinstance(data, dict):
            raise ProviderError("Dropbox returned an unexpected response.")
        raw_entries = data.get("entries")
        if not isinstance(raw_entries, list):
            raw_entries = []
        items: list[ProviderFile] = []
        for entry in raw_entries:
            if not isinstance(entry, dict):
                continue
            tag = entry.get(".tag")
            if tag == "folder":
                name = entry.get("name")
                folder_path = entry.get("path_lower") or entry.get("id")
                if isinstance(name, str) and isinstance(folder_path, str):
                    items.append(
                        ProviderFile(
                            id=folder_path,
                            name=name,
                            mime_type="inode/directory",
                            is_folder=True,
                            is_downloadable=False,
                        )
                    )
            elif tag == "file":
                file_id = entry.get("id")
                name = entry.get("name")
                if not isinstance(file_id, str) or not isinstance(name, str):
                    continue
                mime_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
                raw_size = entry.get("size")
                size = int(raw_size) if isinstance(raw_size, (int, float)) else None
                items.append(
                    ProviderFile(
                        id=file_id,
                        name=name,
                        mime_type=mime_type,
                        size=size,
                        modified_at=parse_provider_datetime(entry.get("server_modified")),
                        is_folder=False,
                        is_downloadable=True,
                    )
                )
        cursor = data.get("cursor")
        next_token = cursor if data.get("has_more") is True and isinstance(cursor, str) else None
        return ProviderListing(items=items, next_page_token=next_token)

    async def download_spec(self, access_token: str, file_id: str) -> ProviderDownloadSpec:
        if not _DROPBOX_FILE_ID_RE.fullmatch(file_id):
            raise ProviderError("Invalid Dropbox file identifier.", status_code=400)
        data = await self._api_json(
            "POST",
            f"{self._api_base}/files/get_metadata",
            access_token=access_token,
            json_body={"path": file_id},
        )
        if not isinstance(data, dict) or data.get(".tag") != "file":
            raise ProviderError("The requested Dropbox item is not a downloadable file.", status_code=404)
        name = data.get("name")
        if not isinstance(name, str) or not name:
            raise ProviderError("Dropbox returned incomplete file information.")
        raw_size = data.get("size")
        size = int(raw_size) if isinstance(raw_size, (int, float)) else None
        try:
            api_arg = json.dumps({"path": file_id}, separators=(",", ":"))
        except (TypeError, ValueError) as exc:  # pragma: no cover - validated id
            raise ProviderError("Invalid Dropbox download request.", status_code=400) from exc
        return ProviderDownloadSpec(
            url="https://content.dropboxapi.com/2/files/download",
            method="POST",
            headers={"Dropbox-API-Arg": api_arg},
            filename=name,
            content_type=mimetypes.guess_type(name)[0] or "application/octet-stream",
            size=size,
        )
