from __future__ import annotations

import base64
import hashlib
import secrets
from datetime import timedelta
from urllib.parse import parse_qs, urlsplit

import jwt
import pytest
from cryptography.fernet import Fernet
from pydantic import ValidationError

from app.core.http import content_disposition
from app.core.security import (
    ACCESS_TOKEN_TYPE,
    REFRESH_TOKEN_TYPE,
    TokenCipher,
    TokenCipherError,
    as_utc,
    constant_time_equals,
    create_access_token,
    create_pkce_pair,
    create_refresh_token,
    decode_token,
    dummy_password_check,
    generate_fernet_key,
    hash_ip,
    hash_password,
    hash_token,
    utcnow,
    verify_password,
)
from app.core.validators import decode_b64, decode_b64url, encode_b64url
from app.schemas.files import FileEnvelope
from app.services.cloud.base import ProviderError, TokenSet
from app.services.cloud.google_drive import GoogleDriveProvider
from app.services.cloud.onedrive import _validate_item_id
from tests.conftest import make_settings
from tests.helpers import b64, b64url, make_envelope


def test_password_hashing_uses_argon2id_and_verifies(tmp_path):
    settings = make_settings(tmp_path)
    password = "Correct-Horse-7-Battery!"
    hashed = hash_password(password, settings)
    assert hashed.startswith("$argon2id$")
    assert password not in hashed
    assert verify_password(password, hashed, settings) == (True, False)
    assert verify_password("wrong-password", hashed, settings) == (False, False)
    assert verify_password(password, "not-a-hash", settings) == (False, False)
    dummy_password_check("anything", settings)


def test_password_hash_rehashes_when_parameters_change(tmp_path):
    strong = make_settings(tmp_path, password_memory_cost=16384, password_time_cost=2)
    weak = make_settings(tmp_path, password_memory_cost=8192, password_time_cost=1)
    hashed = hash_password("Correct-Horse-7-Battery!", strong)
    valid, needs_rehash = verify_password("Correct-Horse-7-Battery!", hashed, weak)
    assert valid is True
    assert needs_rehash is True


def test_jwt_access_and_refresh_tokens_are_typed_and_scoped(tmp_path):
    settings = make_settings(tmp_path)
    access, expires_in = create_access_token("user-1", "session-1", settings)
    assert expires_in == settings.access_token_minutes * 60
    payload = decode_token(access, expected_type=ACCESS_TOKEN_TYPE, settings=settings)
    assert payload["sub"] == "user-1"
    assert payload["sid"] == "session-1"
    assert payload["typ"] == "access"
    assert payload["iss"] == "northvault"
    assert payload["aud"] == "northvault-api"
    assert payload["jti"]

    refresh, expires_at = create_refresh_token("user-1", "session-1", settings)
    refresh_payload = decode_token(refresh, expected_type=REFRESH_TOKEN_TYPE, settings=settings)
    assert refresh_payload["typ"] == "refresh"
    assert expires_at > utcnow() + timedelta(days=13)

    with pytest.raises(jwt.InvalidTokenError):
        decode_token(refresh, expected_type=ACCESS_TOKEN_TYPE, settings=settings)
    with pytest.raises(jwt.InvalidTokenError):
        decode_token(access, expected_type=REFRESH_TOKEN_TYPE, settings=settings)


def test_jwt_rejects_tampering_expiry_and_wrong_audience(tmp_path):
    settings = make_settings(tmp_path)
    token, _ = create_access_token("user-1", "session-1", settings)

    header, payload, signature = token.split(".")
    tampered_payload = base64.urlsafe_b64encode(b'{"sub":"admin"}').rstrip(b"=").decode()
    with pytest.raises(jwt.InvalidTokenError):
        decode_token(f"{header}.{tampered_payload}.{signature}", expected_type=ACCESS_TOKEN_TYPE, settings=settings)

    other = make_settings(tmp_path, secret_key="a-different-secret-key-0123456789-abcdefghijklmnop")
    with pytest.raises(jwt.InvalidTokenError):
        decode_token(token, expected_type=ACCESS_TOKEN_TYPE, settings=other)

    now = utcnow()
    expired = jwt.encode(
        {
            "iss": "northvault",
            "aud": "northvault-api",
            "sub": "user-1",
            "sid": "session-1",
            "typ": "access",
            "jti": secrets.token_urlsafe(8),
            "iat": int((now - timedelta(hours=2)).timestamp()),
            "exp": int((now - timedelta(hours=1)).timestamp()),
        },
        settings.secret_key,
        algorithm="HS256",
    )
    with pytest.raises(jwt.ExpiredSignatureError):
        decode_token(expired, expected_type=ACCESS_TOKEN_TYPE, settings=settings)

    wrong_aud = jwt.encode(
        {
            "iss": "northvault",
            "aud": "someone-else",
            "sub": "user-1",
            "sid": "session-1",
            "typ": "access",
            "jti": secrets.token_urlsafe(8),
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(minutes=5)).timestamp()),
        },
        settings.secret_key,
        algorithm="HS256",
    )
    with pytest.raises(jwt.InvalidAudienceError):
        decode_token(wrong_aud, expected_type=ACCESS_TOKEN_TYPE, settings=settings)


def test_hash_helpers_and_constant_time_compare(tmp_path):
    settings = make_settings(tmp_path)
    token = "some-token-value"
    assert hash_token(token) == hashlib.sha256(token.encode()).hexdigest()
    assert len(hash_token(token)) == 64
    assert constant_time_equals("abc", "abc") is True
    assert constant_time_equals("abc", "abd") is False
    first = hash_ip("203.0.113.5", settings)
    second = hash_ip("203.0.113.5", settings)
    assert first == second and len(first) == 32
    assert hash_ip("203.0.113.6", settings) != first
    assert hash_ip(None, settings) is None
    assert "203.0.113.5" not in first


def test_token_cipher_roundtrip_rotation_and_failure(tmp_path):
    old_key = generate_fernet_key().encode()
    new_key = generate_fernet_key().encode()
    old_cipher = TokenCipher([old_key])
    bundle = {"access_token": "secret-access", "refresh_token": "secret-refresh", "expires_at": None}
    encrypted = old_cipher.encrypt(bundle)
    assert "secret-access" not in encrypted
    assert old_cipher.decrypt(encrypted) == bundle
    assert old_cipher.rotate(encrypted) is None  # already encrypted with the primary key

    rotating = TokenCipher([new_key, old_key])
    assert rotating.decrypt(encrypted) == bundle
    rotated = rotating.rotate(encrypted)
    assert rotated is not None and rotated != encrypted
    assert rotating.decrypt(rotated) == bundle
    assert rotating.rotate(rotated) is None  # now on the primary key

    only_new = TokenCipher([new_key])
    with pytest.raises(TokenCipherError):
        only_new.decrypt(encrypted)
    with pytest.raises(TokenCipherError):
        old_cipher.decrypt("not-a-fernet-token")
    with pytest.raises(ValueError):
        TokenCipher([])
    Fernet(old_key)  # generated key is valid Fernet material


def test_token_set_bundle_roundtrip_and_expiry():
    expires = utcnow() + timedelta(seconds=30)
    tokens = TokenSet(access_token="a", refresh_token="r", expires_at=expires, scopes="read")
    restored = TokenSet.from_bundle(tokens.to_bundle())
    assert restored.access_token == "a"
    assert restored.refresh_token == "r"
    assert restored.scopes == "read"
    assert restored.expires_at is not None and as_utc(restored.expires_at) == expires
    assert tokens.needs_refresh() is True  # within the 60-second refresh skew
    assert TokenSet(access_token="a", expires_at=utcnow() + timedelta(minutes=5)).needs_refresh() is False
    assert TokenSet(access_token="a").needs_refresh() is False
    with pytest.raises(ValueError):
        TokenSet.from_bundle({})


def test_pkce_matches_rfc7636_test_vector():
    verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
    _, challenge = GoogleDriveProvider._challenge_for(verifier)
    assert challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    generated_verifier, generated_challenge = create_pkce_pair()
    assert 43 <= len(generated_verifier) <= 128
    assert "=" not in generated_challenge
    _, recomputed = GoogleDriveProvider._challenge_for(generated_verifier)
    assert recomputed == generated_challenge


def test_google_authorization_url_contains_pkce_state_and_offline_access():
    provider = GoogleDriveProvider(
        client_id="client-123",
        client_secret="secret-456",
        redirect_uri="https://api.example.com/api/v1/connections/google_drive/callback",
    )
    assert provider.configured is True
    verifier, challenge = create_pkce_pair()
    url = provider.authorization_url("state-xyz", verifier)
    parsed = urlsplit(url)
    assert parsed.scheme == "https" and parsed.netloc == "accounts.google.com"
    params = {key: values[0] for key, values in parse_qs(parsed.query).items()}
    assert params["client_id"] == "client-123"
    assert params["response_type"] == "code"
    assert params["state"] == "state-xyz"
    assert params["code_challenge"] == challenge
    assert params["code_challenge_method"] == "S256"
    assert params["access_type"] == "offline"
    assert params["prompt"] == "consent"
    assert "https://www.googleapis.com/auth/drive.readonly" in params["scope"]
    assert "client_secret" not in params


def test_provider_configuration_and_validation(tmp_path):
    from app.services.cloud.onedrive import OneDriveProvider

    unconfigured = GoogleDriveProvider(client_id="", client_secret="", redirect_uri="https://api.example.com/cb")
    assert unconfigured.configured is False
    with pytest.raises(ValueError):
        OneDriveProvider(tenant="../evil", client_id="a", client_secret="b", redirect_uri="https://api.example.com/cb")
    valid = OneDriveProvider(tenant="common", client_id="a", client_secret="b", redirect_uri="https://api.example.com/cb")
    assert valid.authorize_endpoint.startswith("https://login.microsoftonline.com/common/oauth2/v2.0/authorize")
    assert "Files.Read" in valid.authorization_url("s", "verifier")

    with pytest.raises(ProviderError):
        _validate_item_id("bad/id", field="file")
    assert _validate_item_id("root", field="file", allow_root=True) == "root"
    assert _validate_item_id("01BYE5RZ!ABC_1-2", field="file") == "01BYE5RZ!ABC_1-2"


def test_base64_validators_are_strict():
    raw = secrets.token_bytes(16)
    assert decode_b64(b64(raw), "x", exact_bytes=16) == raw
    assert decode_b64url(encode_b64url(raw), "x", max_chars=100) == raw
    assert encode_b64url(raw) == b64url(raw)
    for bad in ("not base64!", "", b64(raw).rstrip("="), "=" + b64(raw), b64(raw).replace("A", "-", 1)):
        if bad == b64(raw):
            continue
        with pytest.raises(ValueError):
            decode_b64(bad, "x")
    with pytest.raises(ValueError):
        decode_b64(b64(raw), "x", exact_bytes=15)
    with pytest.raises(ValueError):
        decode_b64url("abc!", "x", max_chars=100)
    with pytest.raises(ValueError):
        decode_b64url("a", "x", max_chars=0)


def test_file_envelope_validation():
    envelope = make_envelope()
    model = FileEnvelope.model_validate(envelope)
    assert model.v == 1
    assert model.key_wrap == envelope["key_wrap"]

    invalid = [
        {**envelope, "v": 2},
        {**envelope, "alg": "AES-128-GCM"},
        {**envelope, "extra": "nope"},
        {**envelope, "key_wrap": b64(secrets.token_bytes(47))},
        {**envelope, "key_iv": b64(secrets.token_bytes(11))},
        {**envelope, "content_iv": "!!!"},
        {**envelope, "metadata_ct": b64(b"x")},
        {**envelope, "metadata_ct": b64(b"x" * 2305)},
        {**envelope, "metadata_ct": b64(b"x" * 2290 + b"\x00" * 16)},  # 2306 > 2304
    ]
    for case in invalid:
        with pytest.raises(ValidationError):
            FileEnvelope.model_validate(case)
    max_sized = {**envelope, "metadata_ct": b64(b"x" * 2288 + b"\x00" * 16)}
    assert FileEnvelope.model_validate(max_sized)


def test_content_disposition_is_header_injection_safe():
    header = content_disposition('quarterly"\r\nX-Evil: 1.pdf')
    assert "\r" not in header and "\n" not in header
    assert header.startswith('attachment; filename="')
    assert header.count("filename*=") == 1
    assert header == 'attachment; filename="quarterlyX-Evil_ 1.pdf"; filename*=UTF-8\'\'quarterlyX-Evil%3A%201.pdf'
    quoted = content_disposition("résumé 2026.pdf")
    assert quoted.startswith('attachment; filename="resume 2026.pdf"')
    assert "r%C3%A9sum%C3%A9%202026.pdf" in quoted

    fallback = content_disposition("///\\\\")
    assert fallback.endswith("filename*=UTF-8''download")

    quoted_header = content_disposition('a"; filename="evil.exe')
    assert quoted_header.count("filename*=") == 1
    assert "\r" not in quoted_header and "\n" not in quoted_header
