"""Unit tests for provider adapters and the streaming helper (HTTP mocked with respx)."""

from __future__ import annotations

import json
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
import respx

from app.core.errors import ProviderError
from app.services.cloud.base import ProviderDownloadSpec, create_pkce_pair
from app.services.cloud.dropbox import DropboxProvider
from app.services.cloud.google_drive import GoogleDriveProvider
from app.services.cloud.onedrive import OneDriveProvider
from app.services.cloud.streaming import STREAM_CHUNK_SIZE, open_provider_stream

REDIRECT = "https://api.example.com/api/v1/connections/{}/callback"


def google() -> GoogleDriveProvider:
    return GoogleDriveProvider(
        client_id="google-client",
        client_secret="google-secret",
        redirect_uri=REDIRECT.format("google_drive"),
    )


def dropbox() -> DropboxProvider:
    return DropboxProvider(
        client_id="dropbox-client",
        client_secret="dropbox-secret",
        redirect_uri=REDIRECT.format("dropbox"),
    )


def onedrive(tenant: str = "common") -> OneDriveProvider:
    return OneDriveProvider(
        tenant=tenant,
        client_id="ms-client",
        client_secret="ms-secret",
        redirect_uri=REDIRECT.format("onedrive"),
    )


def _form(request: httpx.Request) -> dict[str, str]:
    return {key: values[0] for key, values in parse_qs(request.content.decode()).items()}


# ------------------------------------------------------------------ Google Drive
@respx.mock
async def test_google_token_exchange_and_refresh_send_pkce_and_client_credentials():
    token_route = respx.post("https://oauth2.googleapis.com/token").mock(
        side_effect=[
            httpx.Response(
                200,
                json={
                    "access_token": "google-access",
                    "refresh_token": "google-refresh",
                    "expires_in": 3599,
                    "scope": "openid email https://www.googleapis.com/auth/drive.readonly",
                    "token_type": "Bearer",
                },
            ),
            httpx.Response(200, json={"access_token": "google-access-2", "expires_in": "3600"}),
        ]
    )
    provider = google()
    verifier, _ = create_pkce_pair()
    tokens = await provider.exchange_code("auth-code", verifier)
    assert tokens.access_token == "google-access"
    assert tokens.refresh_token == "google-refresh"
    assert tokens.scopes and "drive.readonly" in tokens.scopes
    assert tokens.expires_at is not None and tokens.needs_refresh() is False

    first = _form(token_route.calls[0].request)
    assert first["grant_type"] == "authorization_code"
    assert first["code"] == "auth-code"
    assert first["code_verifier"] == verifier
    assert first["client_id"] == "google-client"
    assert first["client_secret"] == "google-secret"
    assert first["redirect_uri"] == REDIRECT.format("google_drive")

    refreshed = await provider.refresh_access_token("google-refresh")
    assert refreshed.access_token == "google-access-2"
    assert refreshed.refresh_token is None
    second = _form(token_route.calls[1].request)
    assert second["grant_type"] == "refresh_token"
    assert second["refresh_token"] == "google-refresh"


@respx.mock
async def test_google_token_endpoint_errors_are_mapped_without_leaking_body():
    provider = google()
    route = respx.post("https://oauth2.googleapis.com/token")
    route.mock(return_value=httpx.Response(400, json={"error": "invalid_grant", "error_description": "secret detail"}))
    with pytest.raises(ProviderError) as excinfo:
        await provider.exchange_code("bad", "verifier")
    assert "secret detail" not in excinfo.value.message
    assert "Google Drive" in excinfo.value.message

    route.mock(return_value=httpx.Response(200, text="<html>oops</html>"))
    with pytest.raises(ProviderError):
        await provider.exchange_code("bad", "verifier")

    route.mock(return_value=httpx.Response(200, json={"token_type": "Bearer"}))
    with pytest.raises(ProviderError):
        await provider.exchange_code("bad", "verifier")

    route.mock(side_effect=httpx.ConnectError("offline"))
    with pytest.raises(ProviderError):
        await provider.exchange_code("bad", "verifier")


@respx.mock
async def test_google_identity_and_file_listing_mapping():
    identity_route = respx.get("https://openidconnect.googleapis.com/v1/userinfo").mock(
        return_value=httpx.Response(200, json={"sub": "1234567890", "name": "Ada Lovelace", "email": "ada@example.com"})
    )
    list_route = respx.get("https://www.googleapis.com/drive/v3/files").mock(
        return_value=httpx.Response(
            200,
            json={
                "nextPageToken": "page-2-token",
                "files": [
                    {
                        "id": "file-1",
                        "name": "report.pdf",
                        "mimeType": "application/pdf",
                        "size": "2048",
                        "modifiedTime": "2026-01-02T03:04:05.000Z",
                        "webViewLink": "https://drive.google.com/file/d/file-1/view",
                    },
                    {"id": "folder-1", "name": "Archive", "mimeType": "application/vnd.google-apps.folder"},
                    {
                        "id": "doc-1",
                        "name": "Proposal",
                        "mimeType": "application/vnd.google-apps.document",
                    },
                    {
                        "id": "shortcut-1",
                        "name": "Shortcut",
                        "mimeType": "application/vnd.google-apps.shortcut",
                    },
                    {
                        "id": "map-1",
                        "name": "Custom map",
                        "mimeType": "application/vnd.google-apps.map",
                    },
                    {"name": "missing id", "mimeType": "text/plain"},
                    "not-a-dict",
                ],
            },
        )
    )
    provider = google()
    identity = await provider.fetch_identity("token-1")
    assert identity.account_id == "1234567890"
    assert identity.label == "Ada Lovelace"
    assert identity.email == "ada@example.com"
    assert identity_route.calls[0].request.headers["authorization"] == "Bearer token-1"

    listing = await provider.list_files("token-1", "", "next-page")
    params = list_route.calls[0].request.url.params
    assert params["q"] == "'root' in parents and trashed = false"
    assert params["pageToken"] == "next-page"
    assert params["supportsAllDrives"] == "true"
    assert params["includeItemsFromAllDrives"] == "true"
    assert listing.next_page_token == "page-2-token"
    by_id = {item.id: item for item in listing.items}
    assert list(by_id) == ["file-1", "folder-1", "doc-1", "shortcut-1", "map-1"]

    report = by_id["file-1"]
    assert report.name == "report.pdf" and report.size == 2048
    assert report.is_folder is False and report.is_downloadable is True
    assert report.modified_at is not None and report.modified_at.year == 2026
    assert report.web_url == "https://drive.google.com/file/d/file-1/view"

    assert by_id["folder-1"].is_folder is True and by_id["folder-1"].is_downloadable is False
    assert by_id["doc-1"].mime_type == "application/pdf" and by_id["doc-1"].is_downloadable is True
    assert by_id["shortcut-1"].is_downloadable is False
    assert by_id["map-1"].is_downloadable is False


@respx.mock
async def test_google_download_specs_for_binary_export_folder_and_rejections():
    route = respx.get("https://www.googleapis.com/drive/v3/files/file-1").mock(
        return_value=httpx.Response(
            200, json={"id": "file-1", "name": "report.pdf", "mimeType": "application/pdf", "size": "2048"}
        )
    )
    provider = google()
    spec = await provider.download_spec("token-1", "file-1")
    assert spec.url == "https://www.googleapis.com/drive/v3/files/file-1"
    assert spec.params == {"alt": "media", "supportsAllDrives": "true"}
    assert spec.filename == "report.pdf"
    assert spec.content_type == "application/pdf"
    assert spec.size == 2048
    assert spec.method == "GET" and spec.authorized is True

    respx.get("https://www.googleapis.com/drive/v3/files/doc-1").mock(
        return_value=httpx.Response(
            200, json={"id": "doc-1", "name": "Q4 Proposal", "mimeType": "application/vnd.google-apps.document"}
        )
    )
    exported = await provider.download_spec("token-1", "doc-1")
    assert exported.url == "https://www.googleapis.com/drive/v3/files/doc-1/export"
    assert exported.params == {"mimeType": "application/pdf"}
    assert exported.filename == "Q4 Proposal.pdf"
    assert exported.content_type == "application/pdf"
    assert exported.size is None

    respx.get("https://www.googleapis.com/drive/v3/files/folder-1").mock(
        return_value=httpx.Response(
            200, json={"id": "folder-1", "name": "Archive", "mimeType": "application/vnd.google-apps.folder"}
        )
    )
    with pytest.raises(ProviderError) as folder_error:
        await provider.download_spec("token-1", "folder-1")
    assert folder_error.value.status_code == 400

    respx.get("https://www.googleapis.com/drive/v3/files/map-1").mock(
        return_value=httpx.Response(
            200, json={"id": "map-1", "name": "Map", "mimeType": "application/vnd.google-apps.map"}
        )
    )
    with pytest.raises(ProviderError):
        await provider.download_spec("token-1", "map-1")

    before = len(route.calls)
    for bad in ("../secret", "a/b", "id with space", "x" * 201):
        with pytest.raises(ProviderError) as invalid:
            await provider.list_files("token-1", bad, None)
        assert invalid.value.status_code == 400
    with pytest.raises(ProviderError):
        await provider.download_spec("token-1", "bad/id")
    with pytest.raises(ProviderError):
        await provider.list_files("token-1", "root", "bad token!")
    assert len(route.calls) == before


@respx.mock
async def test_google_http_errors_map_to_typed_provider_errors():
    route = respx.get("https://openidconnect.googleapis.com/v1/userinfo")
    provider = google()

    route.mock(return_value=httpx.Response(401))
    with pytest.raises(ProviderError) as unauthorized:
        await provider.fetch_identity("expired")
    assert unauthorized.value.unauthorized is True

    route.mock(return_value=httpx.Response(429))
    with pytest.raises(ProviderError) as limited:
        await provider.fetch_identity("token")
    assert limited.value.status_code == 503

    route.mock(return_value=httpx.Response(404))
    with pytest.raises(ProviderError) as missing:
        await provider.fetch_identity("token")
    assert missing.value.status_code == 404

    route.mock(return_value=httpx.Response(403))
    with pytest.raises(ProviderError) as denied:
        await provider.fetch_identity("token")
    assert denied.value.unauthorized is False and denied.value.status_code == 502

    route.mock(return_value=httpx.Response(200, json={"email": "no-sub@example.com"}))
    with pytest.raises(ProviderError):
        await provider.fetch_identity("token")


# ----------------------------------------------------------------------- Dropbox
def test_dropbox_authorization_url_requests_offline_access():
    url = dropbox().authorization_url("state-1", "verifier-1")
    parsed = urlsplit(url)
    assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == "https://www.dropbox.com/oauth2/authorize"
    params = parse_qs(parsed.query)
    assert params["token_access_type"] == ["offline"]
    assert params["scope"] == ["account_info.read files.metadata.read files.content.read"]
    assert params["response_type"] == ["code"]
    assert params["client_id"] == ["dropbox-client"]
    assert "client_secret" not in params


@respx.mock
async def test_dropbox_identity_listing_and_pagination():
    identity_route = respx.post("https://api.dropboxapi.com/2/users/get_current_account").mock(
        return_value=httpx.Response(
            200,
            json={"account_id": "dbid:123", "email": "ada@example.com", "name": {"display_name": "Ada L"}},
        )
    )
    list_route = respx.post("https://api.dropboxapi.com/2/files/list_folder").mock(
        return_value=httpx.Response(
            200,
            json={
                "entries": [
                    {".tag": "folder", "name": "Documents", "path_lower": "/documents"},
                    {
                        ".tag": "file",
                        "id": "id:abc_1",
                        "name": "report.pdf",
                        "size": 2048,
                        "server_modified": "2026-01-02T03:04:05Z",
                    },
                    {".tag": "deleted", "name": "gone.txt"},
                    {".tag": "file", "name": "missing-id.txt"},
                    "garbage",
                ],
                "cursor": "cursor-1",
                "has_more": True,
            },
        )
    )
    continue_route = respx.post("https://api.dropboxapi.com/2/files/list_folder/continue").mock(
        return_value=httpx.Response(
            200,
            json={
                "entries": [{".tag": "file", "id": "id:def_2", "name": "notes.txt", "size": 12}],
                "cursor": "cursor-2",
                "has_more": False,
            },
        )
    )
    provider = dropbox()
    identity = await provider.fetch_identity("token-1")
    assert identity.account_id == "dbid:123"
    assert identity.label == "Ada L"
    assert identity.email == "ada@example.com"
    assert identity_route.calls[0].request.headers["authorization"] == "Bearer token-1"

    first = await provider.list_files("token-1", "/documents", None)
    body = json.loads(list_route.calls[0].request.content)
    assert body == {
        "path": "/documents",
        "recursive": False,
        "limit": 100,
        "include_deleted": False,
        "include_non_downloadable_files": False,
    }
    assert first.next_page_token == "cursor-1"
    assert [(item.id, item.name) for item in first.items] == [
        ("/documents", "Documents"),
        ("id:abc_1", "report.pdf"),
    ]
    folder, report = first.items
    assert folder.is_folder is True and folder.is_downloadable is False and folder.mime_type == "inode/directory"
    assert report.is_folder is False and report.size == 2048 and report.mime_type == "application/pdf"
    assert report.modified_at is not None and report.modified_at.year == 2026

    second = await provider.list_files("token-1", "", "cursor-1")
    assert json.loads(continue_route.calls[0].request.content) == {"cursor": "cursor-1"}
    assert second.next_page_token is None
    assert [(item.id, item.name) for item in second.items] == [("id:def_2", "notes.txt")]

    for folder_id in ("documents", "/docs\x00evil", "/" + "a" * 3000):
        with pytest.raises(ProviderError) as bad_folder:
            await provider.list_files("token-1", folder_id, None)
        assert bad_folder.value.status_code == 400
    with pytest.raises(ProviderError):
        await provider.list_files("token-1", "", "x" * 5000)


@respx.mock
async def test_dropbox_download_spec_and_validation():
    metadata_route = respx.post("https://api.dropboxapi.com/2/files/get_metadata").mock(
        return_value=httpx.Response(
            200,
            json={
                ".tag": "file",
                "name": "report.pdf",
                "size": 2048,
                "server_modified": "2026-01-02T03:04:05Z",
                "rev": "0123456789abcdef",
            },
        )
    )
    provider = dropbox()
    spec = await provider.download_spec("token-1", "id:abc_1")
    assert json.loads(metadata_route.calls[0].request.content) == {"path": "id:abc_1"}
    assert spec.url == "https://content.dropboxapi.com/2/files/download"
    assert spec.method == "POST"
    assert spec.headers == {"Dropbox-API-Arg": '{"path":"id:abc_1"}'}
    assert spec.filename == "report.pdf"
    assert spec.content_type == "application/pdf"
    assert spec.size == 2048

    metadata_route.mock(return_value=httpx.Response(200, json={".tag": "folder", "name": "Docs"}))
    with pytest.raises(ProviderError) as folder:
        await provider.download_spec("token-1", "id:folder_1")
    assert folder.value.status_code == 404

    calls_before = len(metadata_route.calls)
    for bad in ("abc", "id:has space", "id:", "id:" + "a" * 250, "/id:abc"):
        with pytest.raises(ProviderError) as invalid:
            await provider.download_spec("token-1", bad)
        assert invalid.value.status_code == 400
    assert len(metadata_route.calls) == calls_before


# ---------------------------------------------------------------------- OneDrive
def test_onedrive_authorization_endpoint_and_tenant_validation():
    provider = onedrive("contoso.onmicrosoft.com")
    url = provider.authorization_url("state-1", "verifier-1")
    parsed = urlsplit(url)
    assert parsed.netloc == "login.microsoftonline.com"
    assert parsed.path == "/contoso.onmicrosoft.com/oauth2/v2.0/authorize"
    params = parse_qs(parsed.query)
    assert params["response_mode"] == ["query"]
    assert params["client_id"] == ["ms-client"]
    assert "Files.Read" in params["scope"][0].split()
    assert "Files.ReadWrite" not in params["scope"][0]
    assert "offline_access" in params["scope"][0].split()
    assert "client_secret" not in params

    for bad_tenant in ("../common", "a/b", "tenant?x=1", "..", "a" * 300, ""):
        if bad_tenant == "":
            assert onedrive("").tenant == "common"
            continue
        with pytest.raises(ValueError):
            onedrive(bad_tenant)


@respx.mock
async def test_onedrive_token_endpoint_uses_tenant_path():
    route = respx.post("https://login.microsoftonline.com/common/oauth2/v2.0/token").mock(
        return_value=httpx.Response(
            200, json={"access_token": "ms-access", "refresh_token": "ms-refresh", "expires_in": 3600}
        )
    )
    provider = onedrive()
    tokens = await provider.exchange_code("code-1", "verifier-1")
    assert tokens.access_token == "ms-access" and tokens.refresh_token == "ms-refresh"
    form = _form(route.calls[0].request)
    assert form["client_id"] == "ms-client"
    assert form["client_secret"] == "ms-secret"
    assert form["code_verifier"] == "verifier-1"
    assert form["redirect_uri"] == REDIRECT.format("onedrive")
    assert form["grant_type"] == "authorization_code"


@respx.mock
async def test_onedrive_identity_and_listing_with_next_link():
    identity_route = respx.get("https://graph.microsoft.com/v1.0/me").mock(
        return_value=httpx.Response(
            200,
            json={
                "id": "user-guid",
                "displayName": "Ada Lovelace",
                "userPrincipalName": "ada@contoso.onmicrosoft.com",
                "mail": None,
            },
        )
    )
    root_route = respx.get("https://graph.microsoft.com/v1.0/me/drive/root/children").mock(
        return_value=httpx.Response(
            200,
            json={
                "value": [
                    {
                        "id": "folder-1",
                        "name": "Documents",
                        "size": 0,
                        "folder": {"childCount": 3},
                        "lastModifiedDateTime": "2026-01-02T03:04:05Z",
                        "webUrl": "https://onedrive.live.com/folder-1",
                    },
                    {
                        "id": "file!1",
                        "name": "notes.txt",
                        "size": 42,
                        "file": {"mimeType": "text/plain"},
                        "lastModifiedDateTime": "2026-01-03T03:04:05Z",
                    },
                    {"id": "nameless"},
                    "junk",
                ],
                "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/drive/root/children?%24skiptoken=abc123&%24top=100",
            },
        )
    )
    folder_route = respx.get("https://graph.microsoft.com/v1.0/me/drive/items/folder-1/children").mock(
        return_value=httpx.Response(200, json={"value": []})
    )
    provider = onedrive()

    identity = await provider.fetch_identity("token-1")
    assert identity.account_id == "user-guid"
    assert identity.label == "Ada Lovelace"
    assert identity.email == "ada@contoso.onmicrosoft.com"
    assert identity_route.calls[0].request.url.params["$select"] == "id,displayName,userPrincipalName,mail"

    root = await provider.list_files("token-1", "", None)
    params = root_route.calls[0].request.url.params
    assert params["$top"] == "100"
    assert root.next_page_token == "abc123"
    assert [item.id for item in root.items] == ["folder-1", "file!1"]
    folder, note = root.items
    assert folder.is_folder is True and folder.is_downloadable is False and folder.size is None
    assert folder.web_url == "https://onedrive.live.com/folder-1"
    assert note.is_folder is False and note.is_downloadable is True
    assert note.mime_type == "text/plain" and note.size == 42

    await provider.list_files("token-1", "folder-1", "abc123")
    folder_params = folder_route.calls[0].request.url.params
    assert folder_params["$skiptoken"] == "abc123"
    assert folder_params["$top"] == "100"

    with pytest.raises(ProviderError) as bad_folder:
        await provider.list_files("token-1", "bad/id", None)
    assert bad_folder.value.status_code == 400
    with pytest.raises(ProviderError):
        await provider.list_files("token-1", "folder-1", "has space")


@respx.mock
async def test_onedrive_download_spec_and_validation():
    item_route = respx.get("https://graph.microsoft.com/v1.0/me/drive/items/file%211").mock(
        return_value=httpx.Response(
            200,
            json={"id": "file!1", "name": "notes.txt", "size": 42, "file": {"mimeType": "text/plain"}},
        )
    )
    provider = onedrive()
    spec = await provider.download_spec("token-1", "file!1")
    assert spec.url == "https://graph.microsoft.com/v1.0/me/drive/items/file%211/content"
    assert spec.filename == "notes.txt"
    assert spec.content_type == "text/plain"
    assert spec.size == 42
    assert spec.authorized is True
    assert item_route.calls[0].request.headers["authorization"] == "Bearer token-1"

    respx.get("https://graph.microsoft.com/v1.0/me/drive/items/folder-1").mock(
        return_value=httpx.Response(200, json={"id": "folder-1", "name": "Docs", "folder": {"childCount": 1}})
    )
    with pytest.raises(ProviderError) as folder:
        await provider.download_spec("token-1", "folder-1")
    assert folder.value.status_code == 400

    calls_before = len(item_route.calls)
    with pytest.raises(ProviderError) as invalid:
        await provider.download_spec("token-1", "bad/id")
    assert invalid.value.status_code == 400
    assert len(item_route.calls) == calls_before


# --------------------------------------------------------------------- Streaming
@respx.mock
async def test_open_provider_stream_yields_content_and_forwards_headers():
    route = respx.post("https://files.example/download/file-1").mock(
        return_value=httpx.Response(200, content=b"hello world")
    )
    spec = ProviderDownloadSpec(
        url="https://files.example/download/file-1",
        method="POST",
        filename="report.pdf",
        headers={"Dropbox-API-Arg": '{"path":"id:abc"}'},
        params={"version": "1"},
    )
    stream = await open_provider_stream(spec, "token-1", provider_name="Example")
    assert stream.spec is spec
    chunks = [chunk async for chunk in stream.chunks()]
    assert b"".join(chunks) == b"hello world"
    request = route.calls[0].request
    assert request.method == "POST"
    assert request.headers["authorization"] == "Bearer token-1"
    assert request.headers["dropbox-api-arg"] == '{"path":"id:abc"}'
    assert request.headers["accept-encoding"] == "identity"
    assert request.url.params["version"] == "1"
    await stream.aclose()  # idempotent after completion


@respx.mock
async def test_open_provider_stream_handles_empty_and_large_bodies():
    respx.get("https://files.example/empty").mock(return_value=httpx.Response(200, content=b""))
    empty = await open_provider_stream(
        ProviderDownloadSpec(url="https://files.example/empty", filename="empty.bin"),
        "token",
        provider_name="Example",
    )
    assert [chunk async for chunk in empty.chunks()] == []

    payload = b"x" * (STREAM_CHUNK_SIZE * 2 + 7)
    respx.get("https://files.example/large").mock(return_value=httpx.Response(200, content=payload))
    large = await open_provider_stream(
        ProviderDownloadSpec(url="https://files.example/large", filename="large.bin"),
        "token",
        provider_name="Example",
    )
    chunks = [chunk async for chunk in large.chunks()]
    assert len(chunks) >= 2
    assert all(len(chunk) <= STREAM_CHUNK_SIZE for chunk in chunks)
    assert b"".join(chunks) == payload


@respx.mock
async def test_open_provider_stream_omits_auth_when_not_authorized_and_maps_errors():
    route = respx.get("https://files.example/public").mock(return_value=httpx.Response(200, content=b"ok"))
    spec = ProviderDownloadSpec(url="https://files.example/public", filename="x.bin", authorized=False)
    stream = await open_provider_stream(spec, "secret-token", provider_name="Example")
    assert "authorization" not in route.calls[0].request.headers
    assert [chunk async for chunk in stream.chunks()] == [b"ok"]

    base = ProviderDownloadSpec(url="https://files.example/err", filename="x.bin")
    route = respx.get("https://files.example/err")
    route.mock(return_value=httpx.Response(401))
    with pytest.raises(ProviderError) as unauthorized:
        await open_provider_stream(base, "token", provider_name="Example")
    assert unauthorized.value.unauthorized is True

    route.mock(return_value=httpx.Response(404))
    with pytest.raises(ProviderError) as missing:
        await open_provider_stream(base, "token", provider_name="Example")
    assert missing.value.status_code == 404

    route.mock(return_value=httpx.Response(429))
    with pytest.raises(ProviderError) as limited:
        await open_provider_stream(base, "token", provider_name="Example")
    assert limited.value.status_code == 503

    route.mock(return_value=httpx.Response(500, text="stack trace that must not leak"))
    with pytest.raises(ProviderError) as server_error:
        await open_provider_stream(base, "token", provider_name="Example")
    assert "stack trace" not in server_error.value.message
    assert "500" in server_error.value.message

    route.mock(side_effect=httpx.ConnectError("no route"))
    with pytest.raises(ProviderError) as transport:
        await open_provider_stream(base, "token", provider_name="Example")
    assert transport.value.status_code == 502
