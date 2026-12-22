# Architecture

Northvault is split into a **Next.js frontend** (deployed on Vercel) and a **FastAPI backend** packaged with PostgreSQL 17 and MongoDB 7 for a VPS (Docker Compose). The defining property is that all file encryption, decryption and key derivation happen in the browser; the backend only stores and serves opaque ciphertext.

Companion documents:

- [`../README.md`](../README.md) — overview, quick start, test status.
- [`../SECURITY.md`](../SECURITY.md) — threat model, cryptography, key rotation, reporting.
- [`DEPLOYMENT.md`](DEPLOYMENT.md) — Vercel + VPS provisioning runbook.

---

## 1. System overview

```
                         ┌──────────────────────────────────────────┐
                         │  Vercel · Next.js 16 App Router            │
                         │  frontend/                                 │
                         │   • client components (React 19)           │
                         │   • WebCrypto E2EE module (lib/crypto.ts)  │
                         │   • access token in memory only            │
                         │   • proxy.ts → per-request CSP nonce       │
                         └──────────────────┬───────────────────────┘
                                            │ HTTPS · JSON · ciphertext
                                            │ Authorization: Bearer <access>
                                            │ HttpOnly refresh cookie + X-CSRF-Token
                                            │ (/api/v1/auth only, credentials: include)
                         ┌──────────────────▼───────────────────────┐
                         │  VPS · Docker Compose (Caddy on 80/443)    │
                         │                                            │
                         │  caddy ──► backend (FastAPI / uvicorn)     │
                         │              ├─► postgres:5432  (private)  │
                         │              ├─► mongo:27017    (private)  │
                         │              └─► volume backend_storage    │
                         └──────────────────┬───────────────────────┘
                                            │ HTTPS · read-only OAuth
                                            ▼
                          Google Drive · Dropbox · Microsoft OneDrive
```

### Backend (`backend/`)

| Layer | Path | Responsibility |
| --- | --- | --- |
| App factory | `app/main.py` | Lifespan (DB engine, blob storage, audit service, token cipher, provider registry), middleware, exception handlers, routers, `/docs` disabled in production. |
| Routes | `app/api/routes/` | `auth.py`, `vault.py`, `files.py`, `connections.py`, `activity.py`, `health.py`. |
| Dependencies | `app/api/deps.py` | Bearer access-token validation bound to a live session row (`AuthContext`), audit helper, service accessors. |
| Core | `app/core/` | `config.py` (Pydantic settings + fail-closed production checks), `security.py` (Argon2id, JWT, token hashing, Fernet `MultiFernet` cipher), `validators.py` (strict base64/base64url), `errors.py` (`AppError`), `http.py` (`Content-Disposition`), `logging.py`. |
| Middleware | `app/middleware/request_context.py` | Pure-ASGI request ID, security headers, JSON access logging, last-resort 500 handler. |
| Data | `app/db/` | Async SQLAlchemy engine/session (`Database`) and declarative `Base`. |
| Models | `app/models/entities.py` | `User`, `AuthSession`, `Vault`, `VaultFile`, `CloudConnection`, `OAuthState`. |
| Schemas | `app/schemas/` | Pydantic request/response models with strict validation. |
| Services | `app/services/` | `storage.py` (`LocalStorage` blob store), `audit.py` (`MongoAuditService`, `MemoryAuditService` for local testing, protocol), `cloud/` (OAuth + read-only provider adapters). |
| Migrations | `alembic/` | `0001_initial.py` creates all six tables and indexes. The container entrypoint runs `alembic upgrade head`. |

### Cloud service (`backend/app/services/cloud/`)

- `base.py` — `CloudProvider` abstract adapter: holds client credentials and redirect URI, builds the authorize URL (PKCE S256, state), exchanges codes, refreshes tokens, normalizes provider items into `ProviderFile`, describes downloads (`ProviderDownloadSpec`).
- `google_drive.py` — Google Drive v3 (`drive.readonly`); exports Google Docs/Sheets/Slides/Drawings to PDF/XLSX/PPTX/PNG on download.
- `dropbox.py` — Dropbox API (`account_info.read`, `files.metadata.read`, `files.content.read`).
- `onedrive.py` — Microsoft Graph `/me/drive` (`Files.Read`, `User.Read`), tenant configurable via `MICROSOFT_TENANT`.
- `registry.py` — maps `google_drive`, `dropbox`, `onedrive` to configured adapters. A provider is reported `configured: false` when its client ID/secret are empty. There is intentionally no `mega` adapter.
- `service.py` — `CloudService`: OAuth state lifecycle, callback handling and frontend redirect outcome, token refresh and reconnect detection, listing, download streaming.
- `streaming.py` — chunked download streaming from provider HTTP responses.

### Frontend (`frontend/`)

| Area | Path | Responsibility |
| --- | --- | --- |
| Routing | `app/` | `/` landing; `/login`, `/register`, `/setup-vault`; route group `(app)` guards and lays out `/dashboard`, `/files`, `/connections`, `/connections/[id]`, `/activity`, `/settings`. |
| Security edge | `proxy.ts` | Generates a fresh CSP nonce per document request and sets the policy on request+response headers. `next.config.ts` adds static headers/HSTS. |
| API client | `lib/api.ts` | `authApi`, `vaultApi`, `filesApi`, `connectionsApi`, `activityApi`, `ApiError`, `clearTokens`; single-flight refresh, one 401 retry, CSRF header, `session_expired` event. |
| Crypto | `lib/crypto.ts` | WebCrypto implementation of the vault (see §5). |
| Types/helpers | `lib/types.ts`, `lib/format.ts`, `lib/validation.ts`, `lib/navigation.ts`, `lib/cn.ts` | Shared API types, formatting/classification (including spreadsheet/Excel/CSV detection before generic `text/*`), password/passphrase checks, safe redirects, class name join. |
| Providers | `components/providers.tsx` → `toast-provider.tsx`, `auth-provider.tsx`, `vault-provider.tsx` | App-wide state: toasts, auth session bootstrap/refresh, unlocked vault key + 15-minute idle auto-lock. |
| Shell & guards | `components/app-shell.tsx`, `components/vault-gate.tsx` | Sidebar/topbar/width-responsive shell with route guard; vault gate that prompts to unlock before Vault-backed pages render. |
| UI kit | `components/ui.tsx`, `components/modal.tsx`, `components/brand.tsx`, `components/activity-row.tsx`, `components/landing-nav-actions.tsx` | Buttons, inputs, password input, badges, notices, page headers, empty states, skeletons, accessible modal. |
| Auth views | `components/auth/*`, `components/auth/auth-frame.tsx` | Sign in, register, first-run vault setup. |
| Workspace views | `components/workspace/*` | `dashboard-view`, `files-view`, `connections-view`, `connection-browser`, `activity-view`, `settings-view`. |
| Styling | `app/globals.css`, `app/auth.module.css`, `app/landing.module.css`, `components/workspace.module.css` | Bespoke "warm paper" design system using CSS custom properties and CSS Modules (no framework, no inline styles). Fonts self-hosted via `@fontsource-variable` (Fraunces, Instrument Sans, JetBrains Mono). |
| Tests | `tests/` | Vitest unit tests for crypto, API client and helpers. |

---

## 2. Data model

### PostgreSQL (transactional state)

| Table | Key columns | Notes |
| --- | --- | --- |
| `users` | `id` (UUID str), `email` (unique), `name`, `password_hash`, `storage_used_bytes`, `storage_quota_bytes`, `failed_login_count`, `locked_until`, `last_login_at`, timestamps | Check constraints keep storage counters non-negative and quota positive. Default quota `DEFAULT_STORAGE_QUOTA_MB` (5120 MiB). |
| `auth_sessions` | `id`, `user_id → users`, `refresh_token_hash`, `previous_refresh_hash`, `csrf_token_hash`, `expires_at`, `revoked_at`, `last_used_at`, `ip_hash`, `user_agent`, `created_at` | One row per login family. Token values are never stored in plaintext. Index `ix_auth_sessions_user_active`. |
| `vaults` | `user_id` (PK/FK), `kdf_algorithm`, `kdf_salt`, `kdf_iterations`, `wrap_algorithm`, `wrapped_key`, `wrap_iv`, timestamps | One vault envelope per user; opaque wrapped VMK. Created once via `POST /vault/initialize`; updated via `PUT /vault`. |
| `vault_files` | `id`, `user_id`, `storage_key` (unique), `ciphertext_size`, `envelope` JSON, timestamps | `envelope` holds `v, alg, key_wrap, key_iv, content_iv, metadata_iv, metadata_ct`. Index `ix_vault_files_user_created`. |
| `cloud_connections` | `id`, `user_id`, `provider`, `provider_account_id`, `account_label`, `account_email`, `encrypted_tokens`, `scopes`, `token_expires_at`, `status`, `last_synced_at`, timestamps | Unique `(user_id, provider, provider_account_id)`. `status` is `active` or `error`. |
| `oauth_states` | `state_hash` (PK), `user_id`, `provider`, `encrypted_code_verifier`, `redirect_uri`, `expires_at`, `created_at` | Single-use PKCE/state rows, consumed on callback and periodically pruned. |

### MongoDB (audit trail)

Database `MONGO_DB` (default `northvault`), collection `activity_events`:

```json
{
  "user_id": "…",
  "action": "file.uploaded",
  "resource_type": "file",
  "resource_id": "…",
  "metadata": {"ciphertext_size": 12345},
  "ip_hash": "…",
  "user_agent": "…",
  "created_at": "…",
  "expires_at": "…"
}
```

- Index `ix_activity_user_created` on `(user_id, created_at desc)` powers the feed.
- TTL index `ttl_activity_expiry` on `expires_at` removes events after `AUDIT_RETENTION_DAYS` (default 180).
- Both indexes are created by `database/mongo/init/01-activity-indexes.js` and re-ensured idempotently at API startup.
- Actions recorded: `user.registered`, `user.login`, `user.logout`, `user.profile_updated`, `user.password_changed`, `session.revoked`, `session.revoked_others`, `session.refresh_reuse_detected`, `vault.initialized`, `vault.key_rotated`, `file.uploaded`, `file.downloaded`, `file.renamed`, `file.deleted`, `connection.authorization_started`, `connection.connected`, `connection.failed`, `connection.disconnected`, `cloud.file_downloaded`.
- Audit writes are best-effort and never fail the triggering request. If MongoDB is unreachable the API still serves everything else; `GET /api/v1/activity` returns `503 audit_unavailable`, which the Activity page shows as a notice.
- Local testing without MongoDB: `AUDIT_BACKEND=memory` selects `MemoryAuditService`, an in-process list with the same filter/pagination shape and retention pruning, a warning logged at startup and no persistence across restarts. Production guards reject the value; `run.bat` uses it together with SQLite.

### Blob storage

`LocalStorage` (`STORAGE_DIR`, `/var/lib/northvault/storage` in Docker, backed by the `backend_storage` volume):

```
<STORAGE_DIR>/<user_id>/<uuid4>          ciphertext blob (raw AES-256-GCM output)
```

Keys are server-generated and validated against `^<uuid>/<uuid>$`; writes stream to a temporary `.part` file under a hard byte limit, `fsync`, then atomically rename. Deleted files remove the row first, then best-effort delete the blob.

---

## 3. Request flows

### 3.1 Sign-in, refresh and logout

1. `POST /api/v1/auth/login` with `{email, password}` and `credentials: "include"`. On success the API sets `nv_refresh` (`HttpOnly`, `Path=/api/v1/auth`, `Secure`, `SameSite`) and `nv_csrf` (JS-readable) and returns `{access_token, expires_in, csrf_token, user}`. The frontend keeps `access_token` in memory and mirrors the CSRF token in `localStorage["northvault.csrf"]`.
2. On page load the auth provider calls `POST /api/v1/auth/refresh` (cookie + `X-CSRF-Token`) to obtain a fresh access token without persisting the old one. Concurrent callers share a single in-flight refresh promise (`single-flight`).
3. Authenticated calls send `Authorization: Bearer <token>` (and `X-CSRF-Token` on state-changing methods). A `401` triggers exactly one refresh-and-retry; if the refresh fails, `clearTokens()` runs and a `session_expired` event sends the user to `/login`.
4. Each refresh rotates the refresh token and invalidates its predecessor. Replaying an already-rotated token revokes the session (`refresh_reuse`). Revoked/expired sessions are rejected even while an access JWT is unexpired because `get_auth_context` checks the session row.
5. `POST /api/v1/auth/logout` revokes the session, clears cookies and the client clears in-memory state.

### 3.2 Vault setup and unlock

1. After registration (or login when `user.vault_initialized` is false), the app redirects to `/setup-vault`.
2. The browser generates a random 256-bit VMK, derives a KEK from the chosen vault passphrase (`PBKDF2-SHA256`, 600,000 iterations, random 16-byte salt), wraps the VMK with AES-256-GCM and `POST`s the envelope to `/api/v1/vault/initialize`. The passphrase never leaves the page. The vault remains unlocked in memory for the session.
3. On later visits, protected pages render inside `VaultGate`. The user enters the vault passphrase; the browser fetches `GET /api/v1/vault`, derives the KEK, unwraps the VMK locally (wrong passphrase → GCM authentication failure → friendly error) and stores the non-extractable-ish in-memory key in the vault provider.
4. The vault auto-locks after 15 minutes of inactivity (`VAULT_IDLE_LOCK_MS`), or immediately from the top-bar lock button. Locking drops the VMK from memory; no plaintext metadata remains rendered.

### 3.3 File upload

1. User drops or picks files (≤ 100 MiB each, filename ≤ 180 chars, MIME ≤ 160 chars; validation in `lib/validation.ts` and `lib/crypto.ts`).
2. For each file the browser calls `encryptFile(vaultKey, bytes, {name, type})`:
   - random 256-bit FK; FK wrapped by VMK (`AAD northvault:file-key:v1`);
   - metadata JSON `{name, type, size}` encrypted by FK (`AAD northvault:file-metadata:v1`), ≤ 2288 bytes plaintext;
   - content encrypted by FK (`AAD northvault:file-content:v1`).
3. `POST /api/v1/files` with `Content-Type: application/octet-stream`, body = ciphertext, and `X-Vault-Envelope` = unpadded base64url of sorted-key compact JSON envelope. No filename or plaintext is sent.
4. Server checks MIME type, envelope shape/decoded sizes, size cap (`MAX_UPLOAD_MB` + 16) while streaming to a temp blob, locks the user row, verifies quota, inserts `vault_files`, adds `ciphertext_size` to `users.storage_used_bytes`, commits, records `file.uploaded`. Failure cleans up the blob and rolls back.
5. The Files page refreshes the list, opens each returned envelope locally (`openEnvelope`) to decrypt metadata, and renders the decrypted name/type/size. Uploads run through a per-file queue with progress and individual status.

### 3.4 Listing and decryption

- `GET /api/v1/files?limit=&offset=` returns newest-first `FileOut` rows plus `storage {used_bytes, quota_bytes}`. Each item contains only `id`, sizes, timestamps and the encrypted envelope.
- The client caches decrypted metadata per file ID in component state (derived from the unlocked VMK). Renaming, search filtering and file-type classification work on decrypted metadata only. If the VMK changes (lock/setup) the cache is discarded.

### 3.5 Download

1. `GET /api/v1/files/{id}/download` returns the blob stream (`application/octet-stream`) with the envelope in the `X-Vault-Envelope` response header; the server verifies the blob exists and its size matches `ciphertext_size`.
2. The browser decodes the envelope header, unwraps the FK with the VMK, decrypts content, checks `ciphertext.length == metadata.size + 16` and plaintext length equals `metadata.size`, then saves a Blob using `metadata.name` and `metadata.type`. Any tamper/integrity failure surfaces as an explicit error instead of a corrupt download.

### 3.6 Rename and delete

- **Rename:** the browser decrypts the metadata, changes `name`, re-encrypts metadata JSON under the existing FK with a fresh IV, and `PATCH /api/v1/files/{id}` with `{metadata_iv, metadata_ct}`. The server validates base64/length limits and replaces only those two envelope fields. Content ciphertext and its blob are untouched.
- **Delete:** `DELETE /api/v1/files/{id}` locks the user row, deletes the row and subtracts the recorded size from usage, commits, then removes the blob. The file disappears permanently; there is no trash/recovery window.

### 3.7 Vault passphrase change

`PUT /api/v1/vault` with `{current_password, kdf_*, wrapped_key, wrap_iv}`. The browser re-wraps the *existing* VMK under the new passphrase before submitting; the server verifies the account password, stores the new envelope and records `vault.key_rotated`. The frontend locks the vault afterwards so the new passphrase must be used next time. Files are not re-encrypted.

### 3.8 Cloud connection OAuth

1. `POST /api/v1/connections/{provider}/authorize` creates a single-use `oauth_states` row (SHA-256 of random `state`, Fernet-encrypted PKCE verifier, 10-minute expiry) and returns the provider authorize URL with `redirect_uri = ${PUBLIC_API_URL}/api/v1/connections/{provider}/callback`.
2. The browser navigates to the provider, the user approves **read-only** scopes, and the provider redirects to the API callback with `code` and `state`.
3. The API consumes the state row atomically (`DELETE … RETURNING`-style count check; missing/expired/replayed → `invalid_state`), decrypts the verifier, exchanges the code for tokens, fetches the account identity, upserts the `cloud_connections` row (encrypting the token bundle), and redirects to `${FRONTEND_URL}/connections?status=connected|error&provider=…&reason=…`.
4. `reason` values surfaced by the Connections page: `access_denied`, `invalid_request`, `invalid_state`, `connect_failed`, `provider_unknown`.

### 3.9 Browsing and cloud download

- `GET /api/v1/connections/{id}/files?folder_id=&page_token=` asks the adapter for a normalized listing (folders, files, modified time, size, web URL, whether directly downloadable). Provider-specific IDs (folder, page tokens, file IDs) are format-validated and URL-encoded by the adapter. Google Workspace native files are flagged for export.
- `GET /api/v1/connections/{id}/files/{file_id}/download` streams bytes from the provider through the API to the browser with a sanitized `Content-Disposition`. This is a pass-through of the user's own cloud file over TLS, not an E2EE vault download; users who want the file sealed in the vault upload it to `/files`.
- When a token refresh fails with a revoked grant, the connection switches to `status: "error"` and requests fail with `409 connection_expired` plus `X-Reconnect-Provider: <provider>`. The UI shows a reconnect banner; only `ApiError.code === "connection_expired"` triggers reconnect messaging.
- `DELETE /api/v1/connections/{id}` disconnects the account (deletes the stored token bundle row) and records `connection.disconnected`.

### 3.10 Activity feed

`GET /api/v1/activity?limit=&offset=` queries MongoDB for the caller's events, newest first. The page groups decrypted-of-nothing public events by day, filters client-side into `All`, `Files` (`file.*`), `Account & vault` (`user.*`, `session.*`, `vault.*`) and `Cloud` (`connection.*`, `cloud.*`), and renders `503 audit_unavailable` as an informational notice.

---

## 4. API reference

Base prefix: `/api/v1` (health endpoints are unprefixed). All authenticated endpoints expect `Authorization: Bearer <access token>`. Errors use `{ "detail": string, "code": string, "request_id": string }`; validation errors add `errors: [{loc, msg, type}]`.

### Health

| Method | Path | Description |
| --- | --- | --- |
| GET | `/health/live` | Liveness with service name and version. No database access. |
| GET | `/health/ready` | Checks PostgreSQL, MongoDB and blob storage; returns `status: "ready"` or `"degraded"` with per-check results, `Cache-Control: no-store`. |

### Auth — `/api/v1/auth`

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| POST | `/register` | — | Create account (`name`, `email`, `password`). Sets cookies; returns `TokenResponse` (`201`). `409 email_taken`. |
| POST | `/login` | — | Sign in. `401 invalid_credentials`, `429 too_many_attempts`. |
| POST | `/refresh` | refresh cookie + CSRF | Rotate refresh token, return a new `TokenResponse`. `401 refresh_missing / refresh_invalid / session_expired / refresh_reuse`. |
| POST | `/logout` | refresh cookie + CSRF | Revoke session, clear cookies (`204`). |
| GET | `/me` | Bearer | Current user with `vault_initialized`. |
| PATCH | `/me` | Bearer | Update display name. |
| POST | `/change-password` | Bearer | Change account password (`current_password`, `new_password`); revokes other sessions (`204`). |
| GET | `/sessions` | Bearer | List active sessions (`id`, `current`, timestamps, `ip_hash`, `user_agent`). |
| DELETE | `/sessions/{session_id}` | Bearer | Revoke one owned session (`204`); clears cookies if it is the current session. |
| POST | `/sessions/revoke-others` | Bearer | Revoke every other active session (`204`). |
| DELETE | `/account` | Bearer | Delete account after password confirmation; removes datasets, blobs, audit events and cookies (`204`). |

`TokenResponse`: `{ access_token, expires_in, csrf_token, user }`.

### Vault — `/api/v1/vault`

| Method | Path | Description |
| --- | --- | --- |
| GET | `""` | Current vault envelope or `{initialized: false}`. |
| POST | `/initialize` | Store the first vault envelope (`201`). `409 vault_exists`. |
| PUT | `""` | Replace envelope under a new passphrase; requires `current_password`. `400 invalid_password`, `404 vault_not_initialized`. |

### Files — `/api/v1/files`

| Method | Path | Description |
| --- | --- | --- |
| GET | `""` | Paginate files: `limit` 1–100 (default 50), `offset` ≥ 0. Returns `items`, `total`, `limit`, `offset`, `storage`. |
| POST | `""` | Upload ciphertext. Requires `Content-Type: application/octet-stream` and `X-Vault-Envelope`. `201 FileOut`. Errors: `400 missing_envelope / invalid_ciphertext / invalid_content_length`, `413 file_too_large / quota_exceeded`, `415 unsupported_media_type`, `422 invalid_envelope`, `500 storage_error`. |
| GET | `/{file_id}` | Fetch one `FileOut` (envelope + sizes). |
| GET | `/{file_id}/download` | Stream ciphertext with envelope in `X-Vault-Envelope`. `404 file_unavailable`, `409 file_corrupted`. |
| PATCH | `/{file_id}` | Replace encrypted metadata `{metadata_iv, metadata_ct}` (rename). |
| DELETE | `/{file_id}` | Permanently delete file and blob (`204`). |

### Connections — `/api/v1/connections`

| Method | Path | Description |
| --- | --- | --- |
| GET | `/providers` | Provider catalog with `configured` flag and read-only scopes. |
| GET | `""` | List the caller's connections. |
| POST | `/{provider_id}/authorize` | Create state row and return `{authorize_url}`. |
| GET | `/{provider_id}/callback` | OAuth redirect target (browser navigation, no Bearer). Always redirects to the frontend with `status`/`provider`/`reason`. |
| DELETE | `/{connection_id}` | Disconnect a provider account (`204`). |
| GET | `/{connection_id}/files` | List folder (`folder_id`, `page_token`). Returns `provider`, `connection_id`, `folder_id`, `items[]`, `next_page_token`. |
| GET | `/{connection_id}/files/{file_id}/download` | Stream a cloud file through the API. |

### Activity — `/api/v1/activity`

| Method | Path | Description |
| --- | --- | --- |
| GET | `""` | Audit feed for the caller (`limit` 1–100, `offset`). `503 audit_unavailable` if MongoDB cannot serve the query. |

### Root

`GET /` returns `{service, version, status}`.

---

## 5. End-to-end encryption summary

The complete specification lives in [`../SECURITY.md`](../SECURITY.md#4-cryptography). Key points:

- PBKDF2-SHA256 (600,000 iterations, 16-byte salt, NFC-normalized passphrase) → 256-bit KEK; AES-256-GCM wraps a random 256-bit VMK.
- Each file has a random 256-bit FK wrapped under the VMK; the FK encrypts both the metadata JSON and the content with independent random IVs.
- AAD domain-separation constants: `northvault:vault-key:v1`, `northvault:file-key:v1`, `northvault:file-content:v1`, `northvault:file-metadata:v1`.
- Envelopes use standard padded base64 inside JSON; the `X-Vault-Envelope` header uses unpadded base64url of sorted-key compact JSON.
- Metadata ciphertext ≤ 2304 bytes (plaintext ≤ 2288), filename ≤ 180 chars, MIME ≤ 160 chars, file ≤ 100 MiB, `kdf_iterations` 600,000–2,000,000.
- Known metadata exposure: exact plaintext file size (ciphertext = plaintext + 16), file count, timestamps, and access patterns. There is no content padding.

---

## 6. Configuration reference

Backend settings are environment variables read by `backend/app/core/config.py` (also loaded from `.env` / `../.env` when present):

| Variable | Default | Notes |
| --- | --- | --- |
| `ENVIRONMENT` | `development` | `development`, `test` or `production` (enables fail-closed checks). |
| `DEBUG` | `false` | Must be false in production. |
| `API_V1_PREFIX` | `/api/v1` | Mount path. |
| `AUTO_CREATE_TABLES` | `false` | Tests only; use Alembic. |
| `SECRET_KEY` | required | JWT signing key, ≥ 32 chars, no placeholder markers. |
| `TOKEN_ENCRYPTION_KEY` | required | One or more comma-separated Fernet keys (newest first). |
| `ACCESS_TOKEN_MINUTES` | `15` | 1–120. |
| `REFRESH_TOKEN_DAYS` | `14` | Session lifetime. |
| `DATABASE_URL` | required | `postgresql+asyncpg://…` (`sqlite+aiosqlite://` only for tests and the `run.bat` local runner; rejected in production). |
| `MONGO_URL`, `MONGO_DB` | localhost, `northvault` | Audit store. |
| `CORS_ORIGINS` | `http://localhost:3000` | Comma-separated explicit origins. |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,testserver` | Explicit in production. |
| `PUBLIC_API_URL`, `FRONTEND_URL` | localhost URLs | HTTPS origins in production; drive OAuth redirect URIs and post-OAuth redirects. |
| `COOKIE_SECURE`, `COOKIE_SAMESITE`, `COOKIE_DOMAIN` | `false`, `lax`, empty | Secure required in production; see deployment guide for SameSite choice. |
| `STORAGE_DIR` | `./var/storage` | Blob root. |
| `MAX_UPLOAD_MB`, `DEFAULT_STORAGE_QUOTA_MB` | `100`, `5120` | Per-file limit and per-user quota. |
| `PASSWORD_MEMORY_COST`, `PASSWORD_TIME_COST`, `PASSWORD_PARALLELISM` | 65536, 3, 4 | Argon2id parameters. |
| `LOGIN_MAX_ATTEMPTS`, `LOGIN_LOCKOUT_MINUTES` | 5, 15 | Account lockout. |
| `AUDIT_RETENTION_DAYS` | 180 | TTL for audit events. |
| `AUDIT_BACKEND` | `mongo` | `mongo` or `memory` (in-process audit for local tests only; production requires `mongo`). |
| `GOOGLE_CLIENT_ID/SECRET`, `DROPBOX_CLIENT_ID/SECRET`, `MICROSOFT_CLIENT_ID/SECRET`, `MICROSOFT_TENANT` | empty, `common` | Empty credentials show the provider as not configured. |

Frontend build-time environment:

| Variable | Notes |
| --- | --- |
| `NEXT_PUBLIC_API_URL` | API origin (e.g. `https://api.example.com`). Inlined in the client bundle and in the CSP `connect-src`/HSTS decision, so changing it requires a rebuild/redeploy. |

Dev-only backend flags used in tests: `AUTO_CREATE_TABLES=true`, SQLite URL, `ENVIRONMENT=test`.

---

## 7. Error handling and request tracing

- Every API response carries `X-Request-ID`; an incoming value matching `^[A-Za-z0-9._-]{8,64}$` is reused, otherwise a new UUID hex is generated. Error bodies echo `request_id`.
- Access logs are one JSON line per request (`request_id`, `method`, `path`, `status`, `duration_ms`) excluding health probes. Unhandled exceptions log a traceback server-side and return a generic `500 internal_error` with the request ID.
- Client-side, `ApiError` captures `status`, `code`, `detail`, `requestId` and optional `reconnectProvider` (from `X-Reconnect-Provider`) so the UI can render targeted messaging (for example reconnect banners for `connection_expired`).

---

## 8. Security headers and CSP

- **Frontend (`frontend/proxy.ts`, `frontend/next.config.ts`):** per-request nonce CSP plus static headers. `connect-src` is `'self'` plus the origin of `NEXT_PUBLIC_API_URL` (plus `ws:`/`wss:` in development only). `script-src` uses `'strict-dynamic'` with the nonce; `style-src` uses the nonce and no `'unsafe-inline'`; object/frame/media are `'none'`; `frame-ancestors 'none'`; `upgrade-insecure-requests` in production. HSTS is emitted only in production builds. Components do not use inline styles or inline handlers, so the strict style policy holds.
- **Backend (`RequestContextMiddleware`, `Caddyfile`):** `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, restrictive `Permissions-Policy`, default `Cache-Control: no-store`, HSTS in production. Uvicorn runs with `--no-server-header`; Caddy strips `Server` and `X-Powered-By` and sets HSTS at the edge.

---

## 9. Frontend architecture details

### Provider tree

`app/layout.tsx` (server) wraps children in `Providers` (`components/providers.tsx`): `ToastProvider` → `AuthProvider` → `VaultProvider`.

- **`AuthProvider`** bootstraps the session by calling refresh when a CSRF token is stored, exposes `user`, `status`, `login`, `register`, `logout`, `refreshUser`, `updateUser`, and listens for `session_expired` to clear state and redirect. Access tokens stay in module memory inside `lib/api.ts`.
- **`VaultProvider`** holds the unlocked `CryptoKey` (VMK) and vault metadata in React state only. It exposes setup, unlock, lock and `changePassphrase`, and resets the idle timer on activity; after 15 idle minutes it locks. `VaultGate` renders a passphrase prompt whenever a page requires the vault and it is locked.
- **`ToastProvider`** renders the toast stack; `useToast()` returns `{ toast }`.

### Routing and guards

- Public: `/`, `/login`, `/register`.
- `(app)` group: client guard in `AppShell` redirects anonymous visitors to `/login?next=…` (validated to same-origin paths) and authenticated users without a vault to `/setup-vault`. Navigation state (mobile drawer) is tied to the current pathname.
- Pages that use `useSearchParams` (`/files`, `/connections`) are wrapped in `<Suspense>`; `/connections/[id]` awaits `params` (Next 16 async params).
- `app/layout.tsx` calls `await connection()` so documents render per request, which is what allows a fresh CSP nonce on every response.

### API client behavior (`lib/api.ts`)

- Token and CSRF storage: access token in module variable; CSRF persisted under `localStorage["northvault.csrf"]`; `clearTokens()` wipes both.
- `authApi`: `register`, `login`, `logout`, `me`, `refresh`, `updateProfile`, `changePassword`, `sessions`, `revokeSession`, `revokeOtherSessions`, `deleteAccount`.
- `vaultApi`: `get`, `initialize`, `rewrap`.
- `filesApi`: `list`, `upload` (raw body + `X-Vault-Envelope`), `download` (returns ciphertext + envelope header), `rename`, `remove`.
- `connectionsApi`: `providers`, `list`, `authorize`, `disconnect`, `browse`, `downloadFile`.
- `activityApi`: `list`.
- Errors are normalized to `ApiError`; only `connection_expired` sets reconnect messaging; network failures produce friendly messages via `errorMessage` in `lib/format.ts`.

### Design system

Bespoke editorial "warm paper" theme: CSS custom properties in `app/globals.css` define paper/ink/accent/moss/rust tones, spacing, radii, shadows and typography; shared primitives (`Button`, `Badge`, `Notice`, `FieldShell`, `PasswordInput`, `PageHeader`, `EmptyState`, `Skeleton`, `Spinner`, `Modal`) and page-level modules (`landing.module.css`, `auth.module.css`, `workspace.module.css`) compose them. There is no utility-class framework and no runtime CSS-in-JS.

---

## 10. Testing strategy

- **Backend (`backend/tests`, pytest + httpx ASGI client + respx):** runs against SQLite (`sqlite+aiosqlite`) with an in-memory/filesystem temp storage and a stubbed audit service by default; provider HTTP calls are mocked with `respx`. Suites cover app health/headers, auth (register/login/refresh rotation/reuse/CSRF/lockout/password/sessions/deletion), vault envelopes, files (upload/download/rename/delete/quota/validation), connections (OAuth state, callback outcomes, listing, download, reconnect, disconnect) and providers (Google Drive, Dropbox, OneDrive adapters), memory audit service behaviour and production config checks. 99 tests.
- **Frontend (`frontend/tests`, Vitest):** `crypto.test.ts` exercises WebCrypto with Node's WebCrypto implementation (vault creation/unlock, wrong passphrase, tamper detection, AAD/envelope binding, header encoding round-trip, metadata/MIME/size limits); `api.test.ts` mocks `fetch` for refresh single-flight, 401 retry, session expiry and `X-Reconnect-Provider` parsing; `helpers.test.ts` covers classification (spreadsheet before text), formatting, safe redirects, `Content-Disposition` filename parsing and blob saving. 45 tests.
- **Build/static checks:** `eslint .` (Next core-web-vitals + TypeScript rules), `tsc --noEmit`, `next build` (production), plus the `next start` CSP/header smoke test described in the README.
- **Browser check (manual, not in CI):** production `next start` + local FastAPI, driven with headless Chrome: sign-in, vault unlock, seven encrypted uploads, download/decrypt, rename, activity feed and all workspace pages. No CSP violations occurred. Screenshots in `docs/screenshots/` were captured during this run.
- **Local runner smoke:** `run.bat` was run end to end on Windows (Python 3.12 venv + Node 22): Next dev server and FastAPI on SQLite with memory audit, `/health/ready`, registration, vault initialize, upload/list/download/rename/delete, activity events, refresh with CSRF and logout.
