from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app.main import create_app
from tests.conftest import FakeAuditService, make_settings
from tests.helpers import register, upload


async def test_root_and_health_endpoints(client):
    root = await client.get("/")
    assert root.status_code == 200
    assert root.json()["status"] == "ok"
    assert root.json()["service"] == "Northvault API"

    live = await client.get("/health/live")
    assert live.status_code == 200
    assert live.json()["status"] == "ok"

    ready = await client.get("/health/ready")
    assert ready.status_code == 200
    assert ready.json() == {
        "status": "ready",
        "checks": {"database": "ok", "audit_store": "ok", "storage": "ok"},
        "version": "1.0.0",
    }
    assert ready.headers["cache-control"] == "no-store"


async def test_readiness_degrades_when_audit_store_is_down(client, audit, monkeypatch):
    async def not_ok() -> bool:
        return False

    monkeypatch.setattr(audit, "ping", not_ok)
    ready = await client.get("/health/ready")
    assert ready.status_code == 503
    assert ready.json()["status"] == "degraded"
    assert ready.json()["checks"]["audit_store"] == "error"
    assert ready.json()["checks"]["database"] == "ok"
    assert (await client.get("/health/live")).status_code == 200


async def test_activity_feed_paginates_and_never_leaks_internal_fields(client, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    assert (await upload(client, headers)).status_code == 201
    assert (await upload(client, headers)).status_code == 201

    response = await client.get("/api/v1/activity?limit=2&offset=0", headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 3
    assert body["limit"] == 2 and body["offset"] == 0
    assert [item["action"] for item in body["items"]] == ["file.uploaded", "file.uploaded"]
    for item in body["items"]:
        assert set(item) == {"id", "action", "resource_type", "resource_id", "metadata", "ip_hash", "created_at"}
        assert "password" not in response.text.lower()
        assert "token" not in response.text.lower()

    second = await client.get("/api/v1/activity?limit=2&offset=2", headers=headers)
    assert second.json()["total"] == 3
    assert [item["action"] for item in second.json()["items"]] == ["user.registered"]

    for query in ("limit=0", "limit=101", "offset=-1", "limit=abc"):
        bad = await client.get(f"/api/v1/activity?{query}", headers=headers)
        assert bad.status_code == 422, query

    unauthenticated = await client.get("/api/v1/activity")
    assert unauthenticated.status_code == 401


async def test_activity_feed_returns_503_when_mongo_query_fails(client, audit, user_payload, monkeypatch):
    registered = await register(client, **user_payload)

    async def broken(*args, **kwargs):
        raise RuntimeError("mongo down")

    monkeypatch.setattr(audit, "list_events", broken)
    response = await client.get("/api/v1/activity", headers=registered["headers"])
    assert response.status_code == 503
    assert response.json()["code"] == "audit_unavailable"


async def test_request_id_echo_validation_and_error_envelopes(client):
    valid = "client-request-1234"
    response = await client.get("/health/live", headers={"X-Request-ID": valid})
    assert response.headers["x-request-id"] == valid

    invalid = await client.get("/health/live", headers={"X-Request-ID": "bad id!"})
    assert invalid.headers["x-request-id"] != "bad id!"
    assert len(invalid.headers["x-request-id"]) == 32

    not_found = await client.get("/api/v1/does-not-exist")
    assert not_found.status_code == 404
    body = not_found.json()
    assert body["code"] == "http_404"
    assert body["request_id"] == not_found.headers["x-request-id"]

    method_not_allowed = await client.post("/api/v1/auth/me")
    assert method_not_allowed.status_code == 405
    assert method_not_allowed.json()["code"] == "http_405"

    malformed = await client.post(
        "/api/v1/auth/login",
        content=b"{not json",
        headers={"Content-Type": "application/json"},
    )
    assert malformed.status_code == 422
    assert malformed.json()["code"] == "validation_error"
    assert malformed.json()["request_id"] == malformed.headers["x-request-id"]


async def test_security_headers_are_present_on_public_responses(client):
    response = await client.get("/health/live")
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert "camera=()" in response.headers["permissions-policy"]
    assert response.headers["cross-origin-opener-policy"] == "same-origin"
    assert "strict-transport-security" not in response.headers  # only in production


async def test_cors_allows_only_configured_origins(app, client):
    preflight = await client.options(
        "/api/v1/auth/login",
        headers={
            "Origin": "http://localhost:3000",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-csrf-token",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == "http://localhost:3000"
    assert preflight.headers["access-control-allow-credentials"] == "true"

    allowed = await client.get("/health/live", headers={"Origin": "http://localhost:3000"})
    assert allowed.headers["access-control-allow-origin"] == "http://localhost:3000"

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        disallowed = await other.get(
            "/api/v1/auth/me",
            headers={"Origin": "https://evil.example", "Authorization": "Bearer nope"},
        )
        assert "access-control-allow-origin" not in disallowed.headers


async def test_untrusted_host_header_is_rejected(app):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://evil.example") as other:
        response = await other.get("/health/live")
        assert response.status_code == 400
        assert response.text == "Invalid host header"


async def test_unhandled_exception_returns_safe_json_with_request_id(app, client):
    async def boom():
        raise RuntimeError("secret internal detail that must not leak")

    app.add_api_route("/__test_boom", boom, methods=["GET"], include_in_schema=False)
    response = await client.get("/__test_boom", headers={"X-Request-ID": "boom-request-1234"})
    assert response.status_code == 500
    body = response.json()
    assert body["code"] == "internal_error"
    assert body["request_id"] == "boom-request-1234"
    assert "secret internal detail" not in response.text
    assert response.headers["x-request-id"] == "boom-request-1234"
    assert response.headers["x-content-type-options"] == "nosniff"


async def test_docs_are_available_outside_production(client):
    assert (await client.get("/docs")).status_code == 200
    schema = await client.get("/openapi.json")
    assert schema.status_code == 200
    paths = schema.json()["paths"]
    assert "/api/v1/files" in paths
    assert "/api/v1/connections/{provider_id}/callback" in paths


def _production_settings(tmp_path, **overrides):
    base = {
        "environment": "production",
        "debug": False,
        "secret_key": "prod-secret-key-0123456789-abcdefghijklmnopqrstuvwxyz-UNIQUE",
        "database_url": "postgresql+asyncpg://northvault:strong@postgres:5432/northvault",
        "mongo_url": "mongodb://mongo:27017",
        "cors_origins": "https://app.example.com",
        "allowed_hosts": "api.example.com,localhost,127.0.0.1",
        "public_api_url": "https://api.example.com",
        "frontend_url": "https://app.example.com",
        "cookie_secure": True,
        "cookie_samesite": "none",
    }
    base.update(overrides)
    return make_settings(tmp_path, **base)


def test_production_settings_fail_closed(tmp_path):
    valid = _production_settings(tmp_path)
    assert valid.is_production and valid.cookie_secure

    # Weak secrets / malformed Fernet keys are rejected in every environment.
    with pytest.raises(ValidationError):
        _production_settings(tmp_path, secret_key="short")
    with pytest.raises(ValidationError):
        _production_settings(tmp_path, secret_key="change-me-change-me-change-me-change-me")
    with pytest.raises(ValidationError):
        _production_settings(tmp_path, token_encryption_key="not-a-fernet-key")

    invalid_overrides = [
        {"cookie_secure": False},
        {"debug": True},
        {"frontend_url": "http://app.example.com"},
        {"public_api_url": "http://api.example.com"},
        {"cors_origins": "http://app.example.com"},
        {"cors_origins": "https://app.example.com,*"},
        {"allowed_hosts": "api.example.com,*"},
        {"database_url": "sqlite+aiosqlite:///./prod.db"},
        {"audit_backend": "memory"},
        {"frontend_url": "https://app.example.com/path"},
    ]
    for override in invalid_overrides:
        with pytest.raises(ValidationError):
            _production_settings(tmp_path, **override)

    # SameSite=None without Secure is rejected in any environment.
    with pytest.raises(ValidationError):
        make_settings(tmp_path, cookie_samesite="none", cookie_secure=False)


async def test_production_app_disables_docs_and_sets_hsts(tmp_path):
    prod_settings = _production_settings(tmp_path)
    prod_app = create_app(prod_settings, audit=FakeAuditService())
    assert prod_app.docs_url is None
    assert prod_app.openapi_url is None
    assert prod_app.redoc_url is None
    async with AsyncClient(transport=ASGITransport(app=prod_app), base_url="https://api.example.com") as prod_client:
        response = await prod_client.get("/health/live", headers={"Origin": "https://app.example.com"})
        assert response.status_code == 200
        assert "max-age=63072000" in response.headers["strict-transport-security"]
        assert response.headers["access-control-allow-origin"] == "https://app.example.com"
        assert (await prod_client.get("/docs")).status_code == 404
