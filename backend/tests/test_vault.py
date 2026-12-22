from __future__ import annotations

import base64
import secrets

from httpx import AsyncClient

from tests.helpers import b64, register


def vault_payload() -> dict[str, object]:
    return {
        "kdf_algorithm": "PBKDF2-SHA256",
        "kdf_salt": b64(secrets.token_bytes(16)),
        "kdf_iterations": 600_000,
        "wrap_algorithm": "AES-256-GCM",
        "wrapped_key": b64(secrets.token_bytes(48)),
        "wrap_iv": b64(secrets.token_bytes(12)),
    }


async def test_vault_requires_authentication(client):
    response = await client.get("/api/v1/vault")
    assert response.status_code == 401
    assert response.json()["code"] == "invalid_token"


async def test_vault_initialize_get_and_duplicate(client, audit, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]

    empty = await client.get("/api/v1/vault", headers=headers)
    assert empty.status_code == 200
    assert empty.json() == {
        "initialized": False,
        "kdf_algorithm": None,
        "kdf_salt": None,
        "kdf_iterations": None,
        "wrap_algorithm": None,
        "wrapped_key": None,
        "wrap_iv": None,
        "updated_at": None,
    }

    payload = vault_payload()
    created = await client.post("/api/v1/vault/initialize", headers=headers, json=payload)
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["initialized"] is True
    for key, value in payload.items():
        assert body[key] == value
    assert body["updated_at"]

    fetched = await client.get("/api/v1/vault", headers=headers)
    assert fetched.status_code == 200
    assert fetched.json()["wrapped_key"] == payload["wrapped_key"]
    assert fetched.json()["kdf_salt"] == payload["kdf_salt"]

    duplicate = await client.post("/api/v1/vault/initialize", headers=headers, json=vault_payload())
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "vault_exists"

    me = await client.get("/api/v1/auth/me", headers=headers)
    assert me.json()["vault_initialized"] is True
    assert "vault.initialized" in audit.actions(registered["user"]["id"])


async def test_vault_initialization_validates_envelope_shapes(client, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]

    cases: list[dict[str, object]] = [
        {**vault_payload(), "wrapped_key": b64(secrets.token_bytes(32))},  # missing GCM tag
        {**vault_payload(), "wrap_iv": b64(secrets.token_bytes(16))},
        {**vault_payload(), "kdf_salt": b64(secrets.token_bytes(8))},
        {**vault_payload(), "kdf_iterations": 100_000},  # below the OWASP-style floor
        {**vault_payload(), "kdf_iterations": 5_000_000},
        {**vault_payload(), "kdf_algorithm": "MD5"},
        {**vault_payload(), "wrap_algorithm": "AES-128-CBC"},
        {**vault_payload(), "wrapped_key": "not base64!!!"},
        {**vault_payload(), "wrapped_key": "!!!!"},
        {**vault_payload(), "wrapped_key": base64.b64encode(secrets.token_bytes(48)).decode().rstrip("=") + "!"},
        {**vault_payload(), "plaintext_key": "should not be accepted"},
    ]
    for case in cases:
        response = await client.post("/api/v1/vault/initialize", headers=headers, json=case)
        assert response.status_code == 422, (case, response.text)
        assert response.json()["code"] == "validation_error"


async def test_vault_rewrap_requires_account_password_and_leaves_old_envelope_on_failure(client, audit, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]

    before_setup = await client.put(
        "/api/v1/vault",
        headers=headers,
        json={**vault_payload(), "current_password": user_payload["password"]},
    )
    assert before_setup.status_code == 404
    assert before_setup.json()["code"] == "vault_not_initialized"

    original = vault_payload()
    assert (await client.post("/api/v1/vault/initialize", headers=headers, json=original)).status_code == 201

    replacement = vault_payload()
    wrong_password = await client.put(
        "/api/v1/vault", headers=headers, json={**replacement, "current_password": "Wrong-Password-1!"}
    )
    assert wrong_password.status_code == 400
    assert wrong_password.json()["code"] == "invalid_password"
    unchanged = await client.get("/api/v1/vault", headers=headers)
    assert unchanged.json()["wrapped_key"] == original["wrapped_key"]

    rotated = await client.put(
        "/api/v1/vault", headers=headers, json={**replacement, "current_password": user_payload["password"]}
    )
    assert rotated.status_code == 200, rotated.text
    for key, value in replacement.items():
        assert rotated.json()[key] == value
    assert rotated.json()["wrapped_key"] != original["wrapped_key"]
    assert "vault.key_rotated" in audit.actions(registered["user"]["id"])


async def test_vault_cannot_be_read_or_modified_outside_auth_context(client, user_payload):
    first = await register(client, **user_payload)
    initialized = await client.post("/api/v1/vault/initialize", headers=first["headers"], json=vault_payload())
    assert initialized.status_code == 201

    # There is no user id in any vault URL; a second user simply has no vault.
    from httpx import ASGITransport

    async with AsyncClient(transport=ASGITransport(app=client._transport.app), base_url="http://testserver") as other:
        second = await register(other, email="grace@example.com", name="Grace Hopper")
        assert (await other.get("/api/v1/vault", headers=second["headers"])).json()["initialized"] is False
