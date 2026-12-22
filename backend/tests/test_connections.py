"""Connection lifecycle tests against a deterministic fake provider.

These tests exercise the real CloudService, token cipher, OAuth state handling
and HTTP layer. Only the provider's remote API is faked.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
import pytest_asyncio
import respx
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select, update

from app.core.security import utcnow
from app.main import create_app
from app.models import CloudConnection, OAuthState
from app.services.cloud.base import (
    CloudProvider,
    ProviderDownloadSpec,
    ProviderError,
    ProviderFile,
    ProviderIdentity,
    ProviderListing,
    TokenSet,
)
from app.services.cloud.registry import ProviderRegistry
from tests.helpers import register

FRONTEND = "http://localhost:3000"


class FakeProvider(CloudProvider):
    id = "fakecloud"
    name = "Fake Cloud"
    description = "Deterministic provider used by the test suite."
    scopes = ["files.read"]
    authorize_endpoint = "https://provider.example/authorize"
    token_endpoint = "https://provider.example/token"

    def __init__(self) -> None:
        super().__init__(
            client_id="fake-client-id",
            client_secret="fake-client-secret",
            redirect_uri="http://localhost:8000/api/v1/connections/fakecloud/callback",
        )
        self.expected_challenge: str | None = None
        self.exchange_error = False
        self.refresh_error = False
        self.unauthorized_once = False
        self.token_lifetime_seconds = 3600
        self.refresh_calls = 0
        self.exchange_calls = 0
        self.download_spec_calls: list[tuple[str, str]] = []
        self.list_calls: list[tuple[str, str, str | None]] = []
        self.identity = ProviderIdentity(account_id="acct-1", label="Ada's Cloud", email="ada@example.com")
        self.listing = ProviderListing(
            items=[
                ProviderFile(
                    id="file-1",
                    name="Quarterly Report.pdf",
                    mime_type="application/pdf",
                    size=11,
                    modified_at=utcnow() - timedelta(days=1),
                    web_url="https://provider.example/view/file-1",
                ),
                ProviderFile(
                    id="folder-1",
                    name="Archive",
                    mime_type="inode/directory",
                    is_folder=True,
                    is_downloadable=False,
                ),
            ],
            next_page_token="next-page",
        )
        self.download_filename = "Quarterly Report.pdf"

    async def exchange_code(self, code: str, code_verifier: str) -> TokenSet:
        self.exchange_calls += 1
        if self.exchange_error:
            raise ProviderError("Fake Cloud rejected the authorization code.")
        if self.expected_challenge is not None:
            _, challenge = self._challenge_for(code_verifier)
            if challenge != self.expected_challenge:
                raise ProviderError("PKCE verification failed.")
        return TokenSet(
            access_token="access-token-1",
            refresh_token="refresh-token-1",
            expires_at=utcnow() + timedelta(seconds=self.token_lifetime_seconds),
            scopes="files.read",
        )

    async def refresh_access_token(self, refresh_token: str) -> TokenSet:
        self.refresh_calls += 1
        if self.refresh_error:
            raise ProviderError("Fake Cloud refused to refresh the token.")
        return TokenSet(
            access_token=f"access-token-refreshed-{self.refresh_calls}",
            refresh_token=f"refresh-token-{self.refresh_calls + 1}",
            expires_at=utcnow() + timedelta(hours=1),
            scopes="files.read",
        )

    async def fetch_identity(self, access_token: str) -> ProviderIdentity:
        return self.identity

    async def list_files(self, access_token: str, folder_id: str, page_token: str | None) -> ProviderListing:
        self.list_calls.append((access_token, folder_id, page_token))
        if self.unauthorized_once:
            self.unauthorized_once = False
            raise ProviderError("Fake Cloud token expired.", unauthorized=True)
        return self.listing

    async def download_spec(self, access_token: str, file_id: str) -> ProviderDownloadSpec:
        self.download_spec_calls.append((access_token, file_id))
        if file_id == "missing":
            raise ProviderError("The requested item was not found in Fake Cloud.", status_code=404)
        if file_id == "folder-1":
            raise ProviderError("Folders cannot be downloaded.", status_code=400)
        return ProviderDownloadSpec(
            url=f"https://files.example/download/{file_id}",
            filename=self.download_filename,
            content_type="application/pdf",
            size=11,
        )


class CloudHarness:
    def __init__(
        self,
        app: Any,
        client: AsyncClient,
        fake: FakeProvider,
        audit: Any,
        settings: Any,
        disabled: FakeProvider,
    ) -> None:
        self.app = app
        self.client = client
        self.fake = fake
        self.audit = audit
        self.settings = settings
        self.disabled = disabled


@pytest_asyncio.fixture
async def cloud(settings, audit):
    fake = FakeProvider()
    disabled = FakeProvider()
    disabled.id = "unconfigured"
    disabled.name = "Unconfigured Cloud"
    disabled.client_id = ""
    registry = ProviderRegistry(settings, adapters={"fakecloud": fake, "unconfigured": disabled})
    application = create_app(settings, audit=audit, providers=registry)
    async with LifespanManager(application):
        async with AsyncClient(
            transport=ASGITransport(app=application),
            base_url="http://testserver",
            headers={"Origin": FRONTEND},
        ) as client:
            yield CloudHarness(application, client, fake, audit, settings, disabled)


async def start_connect(test: CloudHarness, headers: dict[str, str]) -> tuple[str, dict[str, list[str]]]:
    response = await test.client.post("/api/v1/connections/fakecloud/authorize", headers=headers)
    assert response.status_code == 200, response.text
    url = response.json()["authorize_url"]
    parsed = urlsplit(url)
    assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == "https://provider.example/authorize"
    params = parse_qs(parsed.query)
    test.fake.expected_challenge = params["code_challenge"][0]
    return params["state"][0], params


async def connect(test: CloudHarness, headers: dict[str, str]) -> dict[str, Any]:
    state, _ = await start_connect(test, headers)
    callback = await test.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state, "code": "authorization-code-1"},
        follow_redirects=False,
    )
    assert callback.status_code == 302, callback.text
    assert callback.headers["location"] == f"{FRONTEND}/connections?status=connected&provider=fakecloud"
    listing = await test.client.get("/api/v1/connections", headers=headers)
    assert listing.status_code == 200, listing.text
    connections = listing.json()["connections"]
    assert len(connections) == 1
    return connections[0]


async def test_providers_listing_requires_auth_and_reports_configuration(cloud):
    assert (await cloud.client.get("/api/v1/connections/providers")).status_code == 401
    registered = await register(cloud.client)
    response = await cloud.client.get("/api/v1/connections/providers", headers=registered["headers"])
    assert response.status_code == 200
    providers = {item["id"]: item for item in response.json()["providers"]}
    assert set(providers) == {"fakecloud", "unconfigured"}
    assert providers["fakecloud"] == {
        "id": "fakecloud",
        "name": "Fake Cloud",
        "description": "Deterministic provider used by the test suite.",
        "configured": True,
        "scopes": ["files.read"],
    }
    assert providers["unconfigured"]["configured"] is False


async def test_authorize_creates_pkce_state_and_rejects_unconfigured_or_unknown(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]

    unknown = await cloud.client.post("/api/v1/connections/mega/authorize", headers=headers)
    assert unknown.status_code == 404
    assert unknown.json()["code"] == "provider_not_found"

    unconfigured = await cloud.client.post("/api/v1/connections/unconfigured/authorize", headers=headers)
    assert unconfigured.status_code == 503
    assert unconfigured.json()["code"] == "provider_not_configured"

    state, params = await start_connect(cloud, headers)
    assert params["client_id"] == ["fake-client-id"]
    assert params["response_type"] == ["code"]
    assert params["scope"] == ["files.read"]
    assert params["code_challenge_method"] == ["S256"]
    assert params["redirect_uri"] == ["http://localhost:8000/api/v1/connections/fakecloud/callback"]
    assert params["state"] == [state]
    assert len(state) >= 32
    assert "client_secret" not in params

    # Only the hash of the state and an encrypted PKCE verifier are persisted.
    async with cloud.app.state.database.session_factory() as session:
        rows = (await session.execute(select(OAuthState))).scalars().all()
    assert len(rows) == 1
    row = rows[0]
    assert row.state_hash != state
    assert state not in row.encrypted_code_verifier
    verifier_bundle = cloud.app.state.token_cipher.decrypt(row.encrypted_code_verifier)
    _, challenge = FakeProvider._challenge_for(verifier_bundle["code_verifier"])
    assert challenge == params["code_challenge"][0]
    assert "connection.authorization_started" in cloud.audit.actions(registered["user"]["id"])


async def test_full_oauth_callback_stores_encrypted_tokens_and_lists_connection(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    user_id = registered["user"]["id"]
    connection = await connect(cloud, headers)

    assert connection["provider"] == "fakecloud"
    assert connection["provider_name"] == "Fake Cloud"
    assert connection["account_label"] == "Ada's Cloud"
    assert connection["account_email"] == "ada@example.com"
    assert connection["status"] == "active"
    assert connection["created_at"].endswith("Z")

    # Tokens are encrypted at rest with the app cipher, not stored in plaintext.
    async with cloud.app.state.database.session_factory() as session:
        row = await session.get(CloudConnection, connection["id"])
    assert row is not None
    assert "access-token-1" not in row.encrypted_tokens
    assert "refresh-token-1" not in row.encrypted_tokens
    bundle = cloud.app.state.token_cipher.decrypt(row.encrypted_tokens)
    assert bundle["access_token"] == "access-token-1"
    assert bundle["refresh_token"] == "refresh-token-1"

    listing = await cloud.client.get("/api/v1/connections", headers=headers)
    assert "access-token-1" not in listing.text
    assert "refresh-token-1" not in listing.text
    assert "encrypted_tokens" not in listing.text
    actions = cloud.audit.actions(user_id)
    assert "connection.authorization_started" in actions
    assert "connection.connected" in actions
    connected_event = next(e for e in cloud.audit.events if e["action"] == "connection.connected")
    assert connected_event["resource_id"] == connection["id"]
    assert connected_event["metadata"]["success"] is True


async def test_reconnecting_same_provider_account_updates_in_place(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    first = await connect(cloud, headers)

    cloud.fake.identity = ProviderIdentity(account_id="acct-1", label="Renamed Account", email="new@example.com")
    state, _ = await start_connect(cloud, headers)
    second_callback = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state, "code": "authorization-code-2"},
        follow_redirects=False,
    )
    assert second_callback.status_code == 302
    assert "status=connected" in second_callback.headers["location"]

    listing = await cloud.client.get("/api/v1/connections", headers=headers)
    connections = listing.json()["connections"]
    assert len(connections) == 1
    assert connections[0]["id"] == first["id"]
    assert connections[0]["account_label"] == "Renamed Account"
    assert connections[0]["account_email"] == "new@example.com"
    async with cloud.app.state.database.session_factory() as session:
        count = (await session.execute(select(func.count()).select_from(CloudConnection))).scalar_one()
    assert count == 1


@pytest.mark.parametrize(
    ("query", "expected"),
    [
        ({"state": "never-issued", "code": "abc"}, "status=error&provider=fakecloud&reason=invalid_state"),
        ({"code": "abc"}, "status=error&provider=fakecloud&reason=invalid_request"),
        ({"state": "x" * 600, "code": "abc"}, "status=error&provider=fakecloud&reason=invalid_request"),
        ({"state": "abc", "error": "access_denied"}, "status=error&provider=fakecloud&reason=access_denied"),
    ],
)
async def test_callback_error_redirects_never_leak_details(cloud, query, expected):
    response = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback", params=query, follow_redirects=False
    )
    assert response.status_code == 302
    assert response.headers["location"] == f"{FRONTEND}/connections?{expected}"
    assert response.headers["cache-control"] == "no-store"
    assert "error_description" not in response.headers["location"]


async def test_callback_for_unknown_provider_redirects_safely(cloud):
    response = await cloud.client.get(
        "/api/v1/connections/unknown/callback",
        params={"state": "s", "code": "c"},
        follow_redirects=False,
    )
    assert response.status_code == 302
    assert response.headers["location"] == f"{FRONTEND}/connections?status=error&reason=provider_unknown"


async def test_oauth_state_is_single_use_and_expires(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    user_id = registered["user"]["id"]
    state, _ = await start_connect(cloud, headers)

    ok = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state, "code": "code-1"},
        follow_redirects=False,
    )
    assert "status=connected" in ok.headers["location"]

    replayed = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state, "code": "code-1"},
        follow_redirects=False,
    )
    assert replayed.headers["location"] == (
        f"{FRONTEND}/connections?status=error&provider=fakecloud&reason=invalid_state"
    )
    assert cloud.fake.exchange_calls == 1

    # An expired state is rejected and consumed.
    state2, _ = await start_connect(cloud, headers)
    async with cloud.app.state.database.session_factory() as session:
        await session.execute(update(OAuthState).values(expires_at=utcnow() - timedelta(minutes=1)))
        await session.commit()
    expired = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state2, "code": "code-2"},
        follow_redirects=False,
    )
    assert expired.headers["location"] == f"{FRONTEND}/connections?status=error&provider=fakecloud&reason=invalid_state"
    assert cloud.fake.exchange_calls == 1
    # Only the expired-state attempt is attributable to this user; an unknown
    # or already-consumed state has no trustworthy user identity to log against.
    failures = [e for e in cloud.audit.events if e["user_id"] == user_id and e["action"] == "connection.failed"]
    assert len(failures) == 1
    assert failures[0]["metadata"]["provider"] == "fakecloud"
    assert failures[0]["metadata"]["success"] is False


async def test_state_issued_for_one_provider_cannot_be_used_on_another(cloud):
    registered = await register(cloud.client)
    state, _ = await start_connect(cloud, registered["headers"])
    wrong = await cloud.client.get(
        "/api/v1/connections/unconfigured/callback",
        params={"state": state, "code": "code-1"},
        follow_redirects=False,
    )
    assert wrong.headers["location"] == (
        f"{FRONTEND}/connections?status=error&provider=unconfigured&reason=invalid_state"
    )
    # The failed attempt did not consume the legitimate state.
    ok = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state, "code": "code-1"},
        follow_redirects=False,
    )
    assert "status=connected" in ok.headers["location"]


async def test_provider_exchange_failure_redirects_and_audits(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    cloud.fake.exchange_error = True
    state, _ = await start_connect(cloud, headers)
    failed = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback",
        params={"state": state, "code": "code-1"},
        follow_redirects=False,
    )
    assert failed.headers["location"] == f"{FRONTEND}/connections?status=error&provider=fakecloud&reason=connect_failed"
    assert (await cloud.client.get("/api/v1/connections", headers=headers)).json()["connections"] == []
    event = next(e for e in cloud.audit.events if e["action"] == "connection.failed")
    assert event["user_id"] == registered["user"]["id"]
    assert event["metadata"]["success"] is False


async def test_browse_forwards_folder_and_page_token(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)

    response = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files",
        headers=headers,
        params={"folder_id": "folder-1", "page_token": "next-page"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["provider"] == "fakecloud"
    assert body["connection_id"] == connection["id"]
    assert body["folder_id"] == "folder-1"
    assert body["next_page_token"] == "next-page"
    assert body["items"][0]["id"] == "file-1"
    assert body["items"][0]["name"] == "Quarterly Report.pdf"
    assert body["items"][0]["modified_at"].endswith("Z")
    assert body["items"][1]["is_folder"] is True
    assert body["items"][1]["is_downloadable"] is False
    assert cloud.fake.list_calls == [("access-token-1", "folder-1", "next-page")]

    refreshed = await cloud.client.get(f"/api/v1/connections/{connection['id']}/files", headers=headers)
    assert refreshed.status_code == 200
    assert refreshed.json()["folder_id"] == ""
    assert cloud.fake.list_calls[-1] == ("access-token-1", "", None)


async def test_expired_access_token_is_refreshed_before_browsing(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    cloud.fake.token_lifetime_seconds = -60
    connection = await connect(cloud, headers)
    assert cloud.fake.refresh_calls == 0

    browsed = await cloud.client.get(f"/api/v1/connections/{connection['id']}/files", headers=headers)
    assert browsed.status_code == 200, browsed.text
    assert cloud.fake.refresh_calls == 1
    assert cloud.fake.list_calls[-1][0] == "access-token-refreshed-1"

    async with cloud.app.state.database.session_factory() as session:
        row = await session.get(CloudConnection, connection["id"])
    assert row is not None
    assert cloud.app.state.token_cipher.decrypt(row.encrypted_tokens)["refresh_token"] == "refresh-token-2"


async def test_rejected_access_token_triggers_single_forced_refresh(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)
    cloud.fake.unauthorized_once = True

    browsed = await cloud.client.get(f"/api/v1/connections/{connection['id']}/files", headers=headers)
    assert browsed.status_code == 200, browsed.text
    assert cloud.fake.refresh_calls == 1
    assert [call[0] for call in cloud.fake.list_calls] == ["access-token-1", "access-token-refreshed-1"]


async def test_refresh_failure_marks_connection_expired(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)
    cloud.fake.unauthorized_once = True
    cloud.fake.refresh_error = True

    failed = await cloud.client.get(f"/api/v1/connections/{connection['id']}/files", headers=headers)
    assert failed.status_code == 409
    assert failed.json()["code"] == "connection_expired"

    async with cloud.app.state.database.session_factory() as session:
        row = await session.get(CloudConnection, connection["id"])
    assert row is not None and row.status == "error"
    listing = await cloud.client.get("/api/v1/connections", headers=headers)
    assert listing.json()["connections"][0]["status"] == "error"


async def test_unreadable_token_bundle_requires_reconnect(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)
    async with cloud.app.state.database.session_factory() as session:
        await session.execute(
            update(CloudConnection).where(CloudConnection.id == connection["id"]).values(encrypted_tokens="garbage")
        )
        await session.commit()
    failed = await cloud.client.get(f"/api/v1/connections/{connection['id']}/files", headers=headers)
    assert failed.status_code == 409
    assert failed.json()["code"] == "connection_expired"
    assert failed.headers["x-reconnect-provider"] == "fakecloud"


@respx.mock
async def test_cloud_file_download_streams_and_audits(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)
    route = respx.get("https://files.example/download/file-1").mock(
        return_value=httpx.Response(200, content=b"hello world")
    )

    downloaded = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/file-1/download", headers=headers
    )
    assert downloaded.status_code == 200, downloaded.text
    assert downloaded.content == b"hello world"
    assert downloaded.headers["content-type"] == "application/octet-stream"
    assert downloaded.headers["content-length"] == "11"
    assert downloaded.headers["content-disposition"].startswith('attachment; filename="Quarterly Report.pdf"')
    assert downloaded.headers["cache-control"] == "no-store"
    assert route.called
    assert route.calls[0].request.headers["authorization"] == "Bearer access-token-1"
    assert route.calls[0].request.headers["accept-encoding"] == "identity"

    user_id = registered["user"]["id"]
    event = next(e for e in cloud.audit.events if e["action"] == "cloud.file_downloaded")
    assert event["user_id"] == user_id
    assert event["resource_id"] == connection["id"]
    assert event["metadata"] == {"provider": "fakecloud", "size": 11}


@respx.mock
async def test_cloud_download_retries_once_after_upstream_401(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)
    route = respx.get("https://files.example/download/file-1").mock(
        side_effect=[httpx.Response(401), httpx.Response(200, content=b"hello world")]
    )

    downloaded = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/file-1/download", headers=headers
    )
    assert downloaded.status_code == 200, downloaded.text
    assert downloaded.content == b"hello world"
    assert route.call_count == 2
    assert route.calls[0].request.headers["authorization"] == "Bearer access-token-1"
    assert route.calls[1].request.headers["authorization"] == "Bearer access-token-refreshed-1"
    assert cloud.fake.refresh_calls == 1
    assert [token for token, _ in cloud.fake.download_spec_calls] == [
        "access-token-1",
        "access-token-refreshed-1",
    ]


@respx.mock
async def test_cloud_download_repeated_401_marks_connection_error(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)
    respx.get("https://files.example/download/file-1").mock(return_value=httpx.Response(401))

    failed = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/file-1/download", headers=headers
    )
    assert failed.status_code == 409
    assert failed.json()["code"] == "connection_expired"
    async with cloud.app.state.database.session_factory() as session:
        row = await session.get(CloudConnection, connection["id"])
    assert row is not None and row.status == "error"


async def test_provider_errors_are_translated(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)

    missing = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/missing/download", headers=headers
    )
    assert missing.status_code == 404
    assert missing.json()["code"] == "provider_item_not_found"
    assert missing.json()["detail"]

    folder = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/folder-1/download", headers=headers
    )
    assert folder.status_code == 400
    assert folder.json()["code"] == "provider_request_rejected"


@respx.mock
async def test_upstream_429_and_404_become_clean_errors(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)

    respx.get("https://files.example/download/file-1").mock(return_value=httpx.Response(429))
    limited = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/file-1/download", headers=headers
    )
    assert limited.status_code == 503
    assert limited.json()["code"] == "provider_unavailable"

    respx.get("https://files.example/download/file-1").mock(return_value=httpx.Response(404))
    gone = await cloud.client.get(
        f"/api/v1/connections/{connection['id']}/files/file-1/download", headers=headers
    )
    assert gone.status_code == 404
    assert gone.json()["code"] == "provider_item_not_found"


async def test_connections_are_isolated_between_users(cloud):
    owner = await register(cloud.client)
    connection = await connect(cloud, owner["headers"])
    async with AsyncClient(transport=ASGITransport(app=cloud.app), base_url="http://testserver") as other:
        intruder = await register(other, email="mallory@example.com", name="Mallory")
        headers = intruder["headers"]
        assert (await other.get("/api/v1/connections", headers=headers)).json()["connections"] == []
        for method, path in (
            ("get", f"/api/v1/connections/{connection['id']}/files"),
            ("get", f"/api/v1/connections/{connection['id']}/files/file-1/download"),
            ("delete", f"/api/v1/connections/{connection['id']}"),
        ):
            response = await getattr(other, method)(path, headers=headers)
            assert response.status_code == 404, (method, path, response.text)
            assert response.json()["code"] == "connection_not_found"
    assert len((await cloud.client.get("/api/v1/connections", headers=owner["headers"])).json()["connections"]) == 1


async def test_disconnect_removes_connection_and_audits(cloud):
    registered = await register(cloud.client)
    headers = registered["headers"]
    connection = await connect(cloud, headers)

    deleted = await cloud.client.delete(f"/api/v1/connections/{connection['id']}", headers=headers)
    assert deleted.status_code == 204
    assert (await cloud.client.get("/api/v1/connections", headers=headers)).json()["connections"] == []

    again = await cloud.client.delete(f"/api/v1/connections/{connection['id']}", headers=headers)
    assert again.status_code == 404
    assert again.json()["code"] == "connection_not_found"

    event = next(e for e in cloud.audit.events if e["action"] == "connection.disconnected")
    assert event["user_id"] == registered["user"]["id"]
    assert event["resource_id"] == connection["id"]
    assert event["metadata"] == {"provider": "fakecloud"}


async def test_connection_endpoints_require_authentication(cloud):
    for method, path in (
        ("get", "/api/v1/connections"),
        ("get", "/api/v1/connections/providers"),
        ("post", "/api/v1/connections/fakecloud/authorize"),
        ("delete", "/api/v1/connections/some-id"),
        ("get", "/api/v1/connections/some-id/files"),
        ("get", "/api/v1/connections/some-id/files/file-1/download"),
    ):
        response = await getattr(cloud.client, method)(path)
        assert response.status_code == 401, (method, path, response.text)
        assert response.json()["code"] == "invalid_token"
    # OAuth callback is reached by the provider's browser redirect, not a bearer token.
    callback = await cloud.client.get(
        "/api/v1/connections/fakecloud/callback", params={"error": "access_denied"}, follow_redirects=False
    )
    assert callback.status_code == 302
