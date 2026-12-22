from __future__ import annotations

import pytest
from httpx import ASGITransport, AsyncClient

from tests.helpers import ciphertext, register, upload


def _cookie_header(refresh: str, csrf: str) -> str:
    return f"nv_refresh={refresh}; nv_csrf={csrf}"


def _set_cookie_headers(response) -> list[str]:
    return response.headers.get_list("set-cookie")


async def test_register_returns_tokens_secure_cookies_and_audit(client, audit, user_payload):
    response = await client.post("/api/v1/auth/register", json=user_payload)
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["token_type"] == "bearer"
    assert body["expires_in"] == 15 * 60
    assert body["access_token"]
    assert body["user"]["email"] == "ada@example.com"
    assert body["user"]["vault_initialized"] is False
    assert body["user"]["storage_used_bytes"] == 0
    assert body["user"]["storage_quota_bytes"] == 10 * 1024 * 1024
    assert "password" not in body["user"]
    assert body["csrf_token"] and body["csrf_token"] != body["access_token"]

    cookies = _set_cookie_headers(response)
    refresh_cookie = next(c for c in cookies if c.startswith("nv_refresh="))
    csrf_cookie = next(c for c in cookies if c.startswith("nv_csrf="))
    assert "HttpOnly" in refresh_cookie
    assert "Path=/api/v1/auth" in refresh_cookie
    assert "SameSite=lax" in refresh_cookie
    assert "HttpOnly" not in csrf_cookie
    assert "Path=/" in csrf_cookie

    # Security headers and request id are present on normal API responses.
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["cache-control"] == "no-store"
    assert len(response.headers["x-request-id"]) >= 8

    me = await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {body['access_token']}"})
    assert me.status_code == 200
    assert me.json()["vault_initialized"] is False
    assert audit.actions(body["user"]["id"]) == ["user.registered"]


async def test_duplicate_email_and_password_policy(client, user_payload):
    first = await client.post("/api/v1/auth/register", json=user_payload)
    assert first.status_code == 201
    duplicate = await client.post(
        "/api/v1/auth/register", json={**user_payload, "email": "ADA@example.com"}
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "email_taken"

    weak = await client.post(
        "/api/v1/auth/register",
        json={"name": "Weak", "email": "weak@example.com", "password": "short"},
    )
    assert weak.status_code == 422
    payload = weak.json()
    assert payload["code"] == "validation_error"
    assert payload["detail"] == "Request validation failed."
    assert set(payload["errors"][0]) == {"loc", "msg", "type"}
    assert "short" not in weak.text

    common = await client.post(
        "/api/v1/auth/register",
        json={"name": "Common", "email": "common@example.com", "password": "password1234"},
    )
    assert common.status_code == 422

    # Unknown fields are rejected rather than silently ignored.
    extra = await client.post(
        "/api/v1/auth/register", json={**user_payload, "email": "extra@example.com", "is_admin": True}
    )
    assert extra.status_code == 422


async def test_login_errors_normalisation_and_success(app, client, audit, user_payload):
    await client.post("/api/v1/auth/register", json=user_payload)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        unknown = await other.post(
            "/api/v1/auth/login", json={"email": "nobody@example.com", "password": "Whatever-123!"}
        )
        assert unknown.status_code == 401
        assert unknown.json()["code"] == "invalid_credentials"
        wrong = await other.post(
            "/api/v1/auth/login", json={"email": "ada@example.com", "password": "Wrong-Password-1!"}
        )
        assert wrong.status_code == 401
        assert wrong.json()["detail"] == "Invalid email or password."

        ok = await other.post(
            "/api/v1/auth/login", json={"email": "ADA@Example.com", "password": user_payload["password"]}
        )
        assert ok.status_code == 200
        assert ok.json()["user"]["email"] == "ada@example.com"
        me = await other.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {ok.json()['access_token']}"})
        assert me.status_code == 200
    assert "user.login" in audit.actions()


async def test_login_lockout_after_repeated_failures(app, client, settings):
    payload = {"name": "Locked User", "email": "lock@example.com", "password": "Correct-Horse-7-Battery!"}
    await client.post("/api/v1/auth/register", json=payload)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        for _ in range(settings.login_max_attempts):
            failed = await other.post(
                "/api/v1/auth/login", json={"email": payload["email"], "password": "Nope-Nope-123!"}
            )
            assert failed.status_code == 401
            assert failed.json()["code"] == "invalid_credentials"
        locked = await other.post(
            "/api/v1/auth/login", json={"email": payload["email"], "password": payload["password"]}
        )
        assert locked.status_code == 429
        assert locked.json()["code"] == "too_many_attempts"


async def test_refresh_rotation_and_reuse_detection(client):
    registered = await register(client)
    old_access = registered["access_token"]
    old_refresh = client.cookies.get("nv_refresh")
    csrf = client.cookies.get("nv_csrf")
    assert old_refresh and csrf

    rotated = await client.post(
        "/api/v1/auth/refresh",
        headers={"X-CSRF-Token": csrf, "Cookie": _cookie_header(old_refresh, csrf)},
    )
    assert rotated.status_code == 200, rotated.text
    new_access = rotated.json()["access_token"]
    assert rotated.json()["csrf_token"] == csrf  # rotated sessions keep the same CSRF secret
    assert new_access != old_access
    new_refresh = client.cookies.get("nv_refresh")
    assert new_refresh and new_refresh != old_refresh

    # The still-valid access token keeps working after a normal rotation.
    assert (
        await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {old_access}"})
    ).status_code == 200

    # Replaying the rotated-out refresh token revokes the whole session family.
    replay = await client.post(
        "/api/v1/auth/refresh",
        headers={"X-CSRF-Token": csrf, "Cookie": _cookie_header(old_refresh, csrf)},
    )
    assert replay.status_code == 401
    assert replay.json()["code"] == "refresh_reuse"

    after_reuse = await client.post(
        "/api/v1/auth/refresh",
        headers={"X-CSRF-Token": csrf, "Cookie": _cookie_header(new_refresh, csrf)},
    )
    assert after_reuse.status_code == 401
    assert after_reuse.json()["code"] == "session_expired"

    for token in (old_access, new_access):
        response = await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 401
        assert response.json()["code"] == "invalid_token"


async def test_refresh_requires_csrf_and_valid_cookie(client):
    await register(client)
    refresh = client.cookies.get("nv_refresh")
    csrf = client.cookies.get("nv_csrf")

    missing = await client.post("/api/v1/auth/refresh", headers={"Cookie": _cookie_header(refresh, csrf)})
    assert missing.status_code == 403
    assert missing.json()["code"] == "csrf_failed"

    mismatch = await client.post(
        "/api/v1/auth/refresh",
        headers={"X-CSRF-Token": "not-the-csrf-token", "Cookie": _cookie_header(refresh, "not-the-csrf-token")},
    )
    assert mismatch.status_code == 403

    wrong_db_token = await client.post(
        "/api/v1/auth/refresh",
        headers={"X-CSRF-Token": csrf, "Cookie": _cookie_header(refresh, "forged-cookie-value")},
    )
    assert wrong_db_token.status_code == 403

    # A request with no refresh cookie must not fall back to the client cookie jar.
    client.cookies.clear()
    no_cookie = await client.post("/api/v1/auth/refresh", headers={"X-CSRF-Token": csrf})
    assert no_cookie.status_code == 401
    assert no_cookie.json()["code"] == "refresh_missing"

    garbage = await client.post(
        "/api/v1/auth/refresh",
        headers={"X-CSRF-Token": csrf, "Cookie": _cookie_header("not-a-jwt", csrf)},
    )
    assert garbage.status_code == 401
    assert garbage.json()["code"] == "refresh_invalid"


async def test_logout_revokes_session_and_requires_csrf(client):
    registered = await register(client)
    refresh = client.cookies.get("nv_refresh")
    csrf = client.cookies.get("nv_csrf")
    headers = registered["headers"]

    blocked = await client.post(
        "/api/v1/auth/logout", headers={**headers, "Cookie": _cookie_header(refresh, csrf)}
    )
    assert blocked.status_code == 403

    logged_out = await client.post(
        "/api/v1/auth/logout",
        headers={**headers, "X-CSRF-Token": csrf, "Cookie": _cookie_header(refresh, csrf)},
    )
    assert logged_out.status_code == 204
    assert "nv_refresh" not in client.cookies
    assert "nv_csrf" not in client.cookies

    me = await client.get("/api/v1/auth/me", headers=headers)
    assert me.status_code == 401

    # Logout is idempotent when no cookie is present.
    again = await client.post("/api/v1/auth/logout")
    assert again.status_code == 204


async def test_change_password_revokes_other_sessions_and_requires_current(app, client, audit, user_payload):
    registered = await register(client, **user_payload)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        login = await other.post(
            "/api/v1/auth/login", json={"email": user_payload["email"], "password": user_payload["password"]}
        )
        assert login.status_code == 200
        other_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

        wrong = await client.post(
            "/api/v1/auth/change-password",
            headers=registered["headers"],
            json={"current_password": "Definitely-Wrong-9!", "new_password": "Brand-New-Pass-2026!"},
        )
        assert wrong.status_code == 400
        assert wrong.json()["code"] == "invalid_password"

        same = await client.post(
            "/api/v1/auth/change-password",
            headers=registered["headers"],
            json={"current_password": user_payload["password"], "new_password": user_payload["password"]},
        )
        assert same.status_code == 400
        assert same.json()["code"] == "password_unchanged"

        changed = await client.post(
            "/api/v1/auth/change-password",
            headers=registered["headers"],
            json={"current_password": user_payload["password"], "new_password": "Brand-New-Pass-2026!"},
        )
        assert changed.status_code == 204

        assert (await client.get("/api/v1/auth/me", headers=registered["headers"])).status_code == 200
        assert (await other.get("/api/v1/auth/me", headers=other_headers)).status_code == 401

        old_login = await other.post(
            "/api/v1/auth/login", json={"email": user_payload["email"], "password": user_payload["password"]}
        )
        assert old_login.status_code == 401
        new_login = await other.post(
            "/api/v1/auth/login", json={"email": user_payload["email"], "password": "Brand-New-Pass-2026!"}
        )
        assert new_login.status_code == 200
    assert "user.password_changed" in audit.actions()


async def test_sessions_listing_revocation_and_revoke_others(app, client, user_payload):
    registered = await register(client, **user_payload)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        login = await other.post(
            "/api/v1/auth/login",
            json={"email": user_payload["email"], "password": user_payload["password"]},
            headers={"User-Agent": "Second-Device/1.0"},
        )
        assert login.status_code == 200
        other_headers = {"Authorization": f"Bearer {login.json()['access_token']}"}

        sessions = await client.get("/api/v1/auth/sessions", headers=registered["headers"])
        assert sessions.status_code == 200
        listing = sessions.json()["sessions"]
        assert len(listing) == 2
        assert sum(1 for item in listing if item["current"]) == 1
        other_session = next(item for item in listing if not item["current"])
        assert other_session["user_agent"] == "Second-Device/1.0"

        revoked = await client.delete(f"/api/v1/auth/sessions/{other_session['id']}", headers=registered["headers"])
        assert revoked.status_code == 204
        assert (await other.get("/api/v1/auth/me", headers=other_headers)).status_code == 401
        assert (await client.get("/api/v1/auth/me", headers=registered["headers"])).status_code == 200

        older = await client.get("/api/v1/auth/sessions", headers=registered["headers"])
        remaining = older.json()["sessions"]
        assert len(remaining) == 1
        current_id = remaining[0]["id"]
        assert remaining[0]["current"] is True

        # Another login, then revoke all other sessions from the first device.
        login2 = await other.post(
            "/api/v1/auth/login",
            json={"email": user_payload["email"], "password": user_payload["password"]},
        )
        second_headers = {"Authorization": f"Bearer {login2.json()['access_token']}"}
        revoke_others = await client.post("/api/v1/auth/sessions/revoke-others", headers=registered["headers"])
        assert revoke_others.status_code == 204
        assert (await other.get("/api/v1/auth/me", headers=second_headers)).status_code == 401
        assert (await client.get("/api/v1/auth/me", headers=registered["headers"])).status_code == 200

        # Revoking your own session also clears cookies.
        own = await client.delete(f"/api/v1/auth/sessions/{current_id}", headers=registered["headers"])
        assert own.status_code == 204
        assert (await client.get("/api/v1/auth/me", headers=registered["headers"])).status_code == 401
        assert client.cookies.get("nv_refresh") is None

        missing = await client.delete("/api/v1/auth/sessions/does-not-exist", headers=registered["headers"])
        assert missing.status_code == 401  # current session is gone; auth fails first


async def test_profile_update_and_conflicting_paths(client, user_payload):
    registered = await register(client, **user_payload)
    updated = await client.patch(
        "/api/v1/auth/me", headers=registered["headers"], json={"name": "  Ada   King  "}
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "Ada King"
    invalid = await client.patch("/api/v1/auth/me", headers=registered["headers"], json={"name": "   "})
    assert invalid.status_code == 422


async def test_delete_account_removes_blobs_rows_and_audit(app, client, audit, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    created = await upload(client, headers)
    assert created.status_code == 201
    user_id = registered["user"]["id"]
    user_dir = app.state.storage.root / user_id
    assert user_dir.exists() and any(user_dir.iterdir())

    wrong = await client.request(
        "DELETE", "/api/v1/auth/account", headers=headers, json={"password": "Wrong-Password-1!"}
    )
    assert wrong.status_code == 400
    assert wrong.json()["code"] == "invalid_password"

    deleted = await client.request(
        "DELETE", "/api/v1/auth/account", headers=headers, json={"password": user_payload["password"]}
    )
    assert deleted.status_code == 204
    assert client.cookies.get("nv_refresh") is None
    assert not user_dir.exists()
    assert user_id not in {event.get("user_id") for event in audit.events}

    assert (await client.get("/api/v1/auth/me", headers=headers)).status_code == 401
    login = await client.post(
        "/api/v1/auth/login", json={"email": user_payload["email"], "password": user_payload["password"]}
    )
    assert login.status_code == 401

    # The email can be registered again as a brand-new account.
    again = await client.post("/api/v1/auth/register", json=user_payload)
    assert again.status_code == 201
    assert again.json()["user"]["storage_used_bytes"] == 0


@pytest.mark.parametrize(
    "token",
    ["", "not-a-jwt", "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.", "a.b.c"],
)
async def test_bad_bearer_tokens_are_rejected(client, token):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    response = await client.get("/api/v1/auth/me", headers=headers)
    assert response.status_code == 401
    assert response.json()["code"] == "invalid_token"


async def test_token_type_confusion_is_rejected(app, client):
    await register(client)
    refresh_token = client.cookies.get("nv_refresh")
    assert refresh_token
    response = await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {refresh_token}"})
    assert response.status_code == 401


async def test_uploaded_blob_is_opaque_ciphertext_on_disk(app, client, user_payload):
    registered = await register(client, **user_payload)
    body = ciphertext(64)
    created = await upload(client, registered["headers"], body=body)
    assert created.status_code == 201
    stored = list((app.state.storage.root / registered["user"]["id"]).rglob("*"))
    blobs = [path for path in stored if path.is_file()]
    assert len(blobs) == 1
    assert blobs[0].read_bytes() == body
    # The storage path contains only server-generated UUIDs, never user metadata.
    assert blobs[0].relative_to(app.state.storage.root).parts[0] == registered["user"]["id"]
    assert blobs[0].name != "notes.txt"
