from __future__ import annotations

import base64
import json
import secrets

from httpx import ASGITransport, AsyncClient

from app.models import User
from tests.helpers import (
    b64,
    ciphertext,
    decode_b64url,
    envelope_header,
    make_envelope,
    register,
    upload,
)


def _blob_files(app, user_id: str) -> list:
    root = app.state.storage.root / user_id
    if not root.exists():
        return []
    return [path for path in root.rglob("*") if path.is_file()]


async def test_upload_list_download_delete_lifecycle(app, client, audit, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    user_id = registered["user"]["id"]

    empty = await client.get("/api/v1/files", headers=headers)
    assert empty.status_code == 200
    assert empty.json() == {
        "items": [],
        "total": 0,
        "limit": 50,
        "offset": 0,
        "storage": {"used_bytes": 0, "quota_bytes": 10 * 1024 * 1024},
    }

    envelope = make_envelope(name="Q4 Report.pdf", mime="application/pdf", size=64)
    body = ciphertext(64)
    created = await upload(client, headers, body=body, envelope=envelope)
    assert created.status_code == 201, created.text
    file = created.json()
    assert file["envelope"] == envelope
    assert file["ciphertext_size"] == len(body)
    assert file["id"] and file["created_at"] and file["updated_at"]

    listed = await client.get("/api/v1/files", headers=headers)
    assert listed.status_code == 200
    listing = listed.json()
    assert listing["total"] == 1
    assert listing["items"][0] == file
    assert listing["storage"]["used_bytes"] == len(body)
    assert "Q4 Report" not in listed.text

    fetched = await client.get(f"/api/v1/files/{file['id']}", headers=headers)
    assert fetched.status_code == 200
    assert fetched.json() == file

    downloaded = await client.get(f"/api/v1/files/{file['id']}/download", headers=headers)
    assert downloaded.status_code == 200
    assert downloaded.content == body
    assert downloaded.headers["content-type"].startswith("application/octet-stream")
    assert downloaded.headers["content-disposition"].startswith("attachment;")
    assert downloaded.headers["cache-control"] == "no-store"
    assert downloaded.headers["content-length"] == str(len(body))
    returned_envelope = json.loads(decode_b64url(downloaded.headers["x-vault-envelope"]).decode())
    assert returned_envelope == envelope

    assert len(_blob_files(app, user_id)) == 1
    deleted = await client.delete(f"/api/v1/files/{file['id']}", headers=headers)
    assert deleted.status_code == 204
    assert _blob_files(app, user_id) == []

    after = await client.get("/api/v1/files", headers=headers)
    assert after.json()["total"] == 0
    assert after.json()["storage"]["used_bytes"] == 0
    for method, suffix in (("get", ""), ("get", "/download"), ("delete", "")):
        response = await getattr(client, method)(f"/api/v1/files/{file['id']}{suffix}", headers=headers)
        assert response.status_code == 404
        assert response.json()["code"] == "file_not_found"

    actions = audit.actions(user_id)
    assert {"file.uploaded", "file.downloaded", "file.deleted"} <= set(actions)


async def test_rename_replaces_only_encrypted_metadata(client, audit, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    envelope = make_envelope(name="draft.txt", mime="text/plain", size=32)
    body = ciphertext(32)
    file = (await upload(client, headers, body=body, envelope=envelope)).json()

    new_iv = secrets.token_bytes(12)
    new_metadata = json.dumps({"name": "final.txt", "mime": "text/plain", "size": 32}).encode()
    new_ct = new_metadata + b"\x01" * 16
    renamed = await client.patch(
        f"/api/v1/files/{file['id']}",
        headers=headers,
        json={"metadata_iv": b64(new_iv), "metadata_ct": b64(new_ct)},
    )
    assert renamed.status_code == 200, renamed.text
    updated = renamed.json()["envelope"]
    for unchanged in ("v", "alg", "key_wrap", "key_iv", "content_iv"):
        assert updated[unchanged] == envelope[unchanged]
    assert updated["metadata_iv"] == b64(new_iv)
    assert updated["metadata_ct"] == b64(new_ct)
    assert renamed.json()["ciphertext_size"] == len(body)

    downloaded = await client.get(f"/api/v1/files/{file['id']}/download", headers=headers)
    assert downloaded.content == body
    assert json.loads(decode_b64url(downloaded.headers["x-vault-envelope"]))["metadata_ct"] == b64(new_ct)

    invalid_cases = [
        {"metadata_iv": b64(secrets.token_bytes(11)), "metadata_ct": b64(new_ct)},
        {"metadata_iv": b64(secrets.token_bytes(12)), "metadata_ct": b64(b"x" * 2300 + b"\x00" * 16)},
        {"metadata_iv": b64(secrets.token_bytes(12)), "metadata_ct": b64(b"x")},
        {"metadata_iv": b64(secrets.token_bytes(12)), "metadata_ct": b64(new_ct), "extra": 1},
        {"metadata_iv": "not base64!", "metadata_ct": b64(new_ct)},
        {},
    ]
    for case in invalid_cases:
        response = await client.patch(f"/api/v1/files/{file['id']}", headers=headers, json=case)
        assert response.status_code == 422, (case, response.text)
    unchanged = await client.get(f"/api/v1/files/{file['id']}", headers=headers)
    assert unchanged.json()["envelope"]["metadata_ct"] == b64(new_ct)
    assert "file.renamed" in audit.actions(registered["user"]["id"])


async def test_files_are_isolated_between_users(app, client, user_payload):
    owner = await register(client, **user_payload)
    file = (await upload(client, owner["headers"], body=ciphertext(48))).json()
    envelope = file["envelope"]
    rename = {"metadata_iv": b64(secrets.token_bytes(12)), "metadata_ct": b64(b"x" * 20)}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as other:
        intruder = await register(other, email="intruder@example.com", name="Intruder")
        headers = intruder["headers"]

        empty = await other.get("/api/v1/files", headers=headers)
        assert empty.json()["total"] == 0
        assert empty.json()["storage"]["used_bytes"] == 0

        for method, path, kwargs in (
            ("get", f"/api/v1/files/{file['id']}", {}),
            ("get", f"/api/v1/files/{file['id']}/download", {}),
            ("patch", f"/api/v1/files/{file['id']}", {"json": rename}),
            ("delete", f"/api/v1/files/{file['id']}", {}),
        ):
            response = await getattr(other, method)(path, headers=headers, **kwargs)
            assert response.status_code == 404, (method, path, response.text)
            assert response.json()["code"] == "file_not_found"

        nobody = await register(client, email="nobody@example.com", name="Nobody") if False else None  # noqa: F841
    unchanged = await client.get(f"/api/v1/files/{file['id']}", headers=owner["headers"])
    assert unchanged.status_code == 200
    assert unchanged.json()["envelope"] == envelope


async def test_upload_rejects_bad_requests_without_storing_anything(app, client, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    user_id = registered["user"]["id"]

    missing = await client.post(
        "/api/v1/files", headers={**headers, "Content-Type": "application/octet-stream"}, content=ciphertext(32)
    )
    assert missing.status_code == 400
    assert missing.json()["code"] == "missing_envelope"

    wrong_type = await upload(client, headers, extra_headers={"Content-Type": "application/json"})
    assert wrong_type.status_code == 415

    short_body = await upload(client, headers, body=b"tiny")
    assert short_body.status_code == 400
    assert short_body.json()["code"] == "invalid_ciphertext"

    empty_body = await upload(client, headers, body=b"")
    assert empty_body.status_code == 400
    assert empty_body.json()["code"] == "invalid_ciphertext"

    too_long_body = await upload(client, headers, body=ciphertext(5 * 1024 * 1024 + 17))
    assert too_long_body.status_code == 413
    assert too_long_body.json()["code"] == "file_too_large"

    bad_headers = [
        "not-base64!!!",
        base64.urlsafe_b64encode(b"not json").rstrip(b"=").decode(),
        base64.urlsafe_b64encode(b"[]").rstrip(b"=").decode(),
        envelope_header({**make_envelope(), "extra": "field"}),
        envelope_header({**make_envelope(), "v": 2}),
        envelope_header({**make_envelope(), "alg": "AES-256-CBC"}),
        envelope_header({**make_envelope(), "key_wrap": b64(secrets.token_bytes(12))}),
        envelope_header({**make_envelope(), "key_iv": b64(secrets.token_bytes(16))}),
        envelope_header({**make_envelope(), "content_iv": b64(secrets.token_bytes(16))}),
        envelope_header({**make_envelope(), "metadata_iv": b64(secrets.token_bytes(16))}),
        envelope_header({**make_envelope(), "metadata_ct": b64(b"x")}),
        envelope_header({**make_envelope(), "metadata_ct": b64(b"x" * 2300 + b"\x00" * 16)}),
        envelope_header({**make_envelope(), "metadata_ct": "%%%%"}),
    ]
    for header in bad_headers:
        response = await upload(client, headers, header=header)
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "invalid_envelope"

    listing = await client.get("/api/v1/files", headers=headers)
    assert listing.json()["total"] == 0
    assert listing.json()["storage"]["used_bytes"] == 0
    assert _blob_files(app, user_id) == []


async def test_quota_exceeded_cleans_up_written_blob(app, client, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    user_id = registered["user"]["id"]

    async with app.state.database.session_factory() as session:
        user = await session.get(User, user_id)
        user.storage_quota_bytes = 40
        await session.commit()

    first = await upload(client, headers, body=ciphertext(32))
    assert first.status_code == 201
    second = await upload(client, headers, body=ciphertext(32))
    assert second.status_code == 413
    assert second.json()["code"] == "quota_exceeded"

    listing = await client.get("/api/v1/files", headers=headers)
    assert listing.json()["total"] == 1
    assert listing.json()["storage"] == {"used_bytes": 32, "quota_bytes": 40}
    assert len(_blob_files(app, user_id)) == 1

    # After deleting the first file there is room again.
    assert (await client.delete(f"/api/v1/files/{first.json()['id']}", headers=headers)).status_code == 204
    retry = await upload(client, headers, body=ciphertext(32))
    assert retry.status_code == 201


async def test_exact_gcm_tag_sized_ciphertext_is_accepted(client, user_payload):
    registered = await register(client, **user_payload)
    exact = await upload(client, registered["headers"], body=ciphertext(16))
    assert exact.status_code == 201
    assert exact.json()["ciphertext_size"] == 16


async def test_pagination_and_query_bounds(client, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    ids = []
    for index in range(3):
        created = await upload(client, headers, envelope=make_envelope(name=f"file-{index}.txt"))
        assert created.status_code == 201
        ids.append(created.json()["id"])

    page1 = await client.get("/api/v1/files?limit=2&offset=0", headers=headers)
    page2 = await client.get("/api/v1/files?limit=2&offset=2", headers=headers)
    assert page1.status_code == page2.status_code == 200
    assert page1.json()["total"] == page2.json()["total"] == 3
    page1_ids = [item["id"] for item in page1.json()["items"]]
    page2_ids = [item["id"] for item in page2.json()["items"]]
    assert len(page1_ids) == 2 and len(page2_ids) == 1
    assert set(page1_ids).isdisjoint(page2_ids)
    assert set(page1_ids + page2_ids) == set(ids)

    for query in ("limit=0", "limit=101", "offset=-1", "offset=100001", "limit=abc"):
        bad = await client.get(f"/api/v1/files?{query}", headers=headers)
        assert bad.status_code == 422, query


async def test_missing_or_tampered_blob_is_reported(app, client, user_payload):
    registered = await register(client, **user_payload)
    headers = registered["headers"]
    user_id = registered["user"]["id"]
    file = (await upload(client, headers, body=ciphertext(32))).json()
    blob = _blob_files(app, user_id)[0]

    with blob.open("ab") as handle:
        handle.write(b"corrupt")
    corrupted = await client.get(f"/api/v1/files/{file['id']}/download", headers=headers)
    assert corrupted.status_code == 409
    assert corrupted.json()["code"] == "file_corrupted"

    blob.unlink()
    missing = await client.get(f"/api/v1/files/{file['id']}/download", headers=headers)
    assert missing.status_code == 404
    assert missing.json()["code"] == "file_unavailable"

    # Metadata can still be deleted even if the encrypted blob vanished.
    assert (await client.delete(f"/api/v1/files/{file['id']}", headers=headers)).status_code == 204


async def test_all_file_endpoints_require_authentication(client):
    for method, path, kwargs in (
        ("get", "/api/v1/files", {}),
        ("post", "/api/v1/files", {"content": b"x" * 32}),
        ("get", "/api/v1/files/abc", {}),
        ("get", "/api/v1/files/abc/download", {}),
        ("patch", "/api/v1/files/abc", {"json": {}}),
        ("delete", "/api/v1/files/abc", {}),
    ):
        response = await getattr(client, method)(path, **kwargs)
        assert response.status_code == 401, (method, path, response.text)
        assert response.json()["code"] == "invalid_token"
