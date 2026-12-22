# Security Policy & Threat Model

Northvault is a **zero-knowledge encrypted file vault** with optional read-only cloud connections. This document describes what the system protects, what it deliberately does not, how the cryptography works, and how to report a problem.

> **Verification status:** backend tests and lint, frontend lint/typecheck/unit tests/build, a production `next start` header/CSP check, and a headless Chrome end-to-end run against the local API all passed. The Docker Compose stack, real PostgreSQL/MongoDB servers and live OAuth callbacks have not been exercised yet. Treat anything below marked *operational* as configuration to verify during provisioning; see section 9 and the checklist in `docs/DEPLOYMENT.md`.

---

## 1. Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability. Use GitHub's private vulnerability reporting from the repository's **Security** tab if it is enabled, or contact the maintainer privately through the contact method listed on their GitHub profile. Include:

- a description and impact assessment,
- reproduction steps or a proof of concept,
- the affected component (frontend, backend, deployment) and version/commit.

You can expect an acknowledgement, a fix or mitigation plan, and credit if you wish once a fix is released. Please do not test against a production deployment containing other people's data; use a local instance.

## 2. Supported versions

| Version | Supported |
| --- | --- |
| `1.x` (current) | Yes |

Only the latest `1.x` release receives security fixes.

---

## 3. Trust model

### 3.1 Assets

| Asset | Where it lives | Who can read it |
| --- | --- | --- |
| Account password | Never stored; Argon2id hash in PostgreSQL | Nobody (hash only) |
| Vault passphrase | Never stored, never transmitted | Only the user's browser, transiently |
| Vault Master Key (VMK), 256-bit random | Wrapped under passphrase-derived KEK; held in JS memory while unlocked | Only the user's browser |
| Per-file keys, 256-bit random | Wrapped under VMK inside each file envelope; held in JS memory during one operation | Only the user's browser |
| File contents | AES-256-GCM ciphertext in blob storage | Only the user's browser |
| File names, MIME types, plaintext sizes | AES-256-GCM ciphertext in each file's metadata envelope | Only the user's browser |
| Access token (JWT, 15 min) | JavaScript memory of the open tab | Browser tab + API |
| Refresh token (opaque to JS, 14 days) | `HttpOnly; Secure` cookie scoped to `/api/v1/auth` | Browser only; server stores a SHA-256 hash |
| CSRF token | Readable cookie `nv_csrf` + `X-CSRF-Token` header; copy kept in `localStorage` | Browser tab + API |
| Cloud provider OAuth tokens | Fernet-encrypted in PostgreSQL | API process only |
| Audit trail | MongoDB (hashed IP, user agent, event metadata) | API process only |

### 3.2 Trust boundaries

```
   ┌──────────────────────── User's browser (TRUSTED for plaintext) ────────────────────────┐
   │  Next.js client bundle · WebCrypto · memory-only VMK + access token                    │
   └───────────────────────────────┬────────────────────────────────────────────────────────┘
                                   │  TLS 1.2/1.3
                                   │  ciphertext + encrypted envelopes + auth headers only
   ┌───────────────────────────────▼────────────────────────────────────────────────────────┐
   │  Northvault API (NOT trusted with plaintext)                                            │
   │    FastAPI · PostgreSQL · MongoDB · blob volume · cloud provider adapters               │
   └───────────────────────────────┬────────────────────────────────────────────────────────┘
                                   │  TLS, read-only OAuth scopes
                                   ▼
             Google Drive · Dropbox · Microsoft OneDrive
```

- The **browser** is trusted to hold plaintext and keys. A compromised browser, a malicious extension, or injected script in the Northvault origin is outside the protection of the encryption.
- The **API server, databases and blob storage are untrusted with contents.** A full dump of PostgreSQL, MongoDB and the storage volume yields only ciphertext, wrapped keys, account hashes and provider tokens. It does not yield file names, MIME types, plaintext or vault keys. The vault passphrase is the only missing input, and it is never sent.
- **Cloud providers** are trusted only with the read-only OAuth grant the user approves. Northvault never receives the user's provider password.

### 3.3 In scope

- Unauthorized reading of file contents, file names, MIME types or vault keys from server-side data (databases, blob storage, backups, logs).
- Auth/session bypass, token theft, CSRF, session fixation, privilege escalation between accounts.
- Stored/reflected XSS and clickjacking in the frontend, and bypasses of the strict CSP.
- IDOR on files, connections or sessions belonging to another user.
- OAuth flow flaws in the cloud connection callback (state, redirect, token handling).
- Path traversal or storage escape through storage keys.
- Server-side request forgery through provider-controlled identifiers.

### 3.4 Out of scope / accepted limitations

- **Server-visible metadata.** The API necessarily sees account email/name, timestamps, number of files, and **exact ciphertext sizes**. Since AES-GCM adds a fixed 16-byte tag and there is no content padding, ciphertext size reveals exact plaintext file size. The server also sees access times, request IPs (hashed in audit events) and the user's cloud account identity/email returned by OAuth. Defending against a global network observer is the job of TLS.
- **Compromised client.** Malware or a malicious extension on the user's device, or script executing in the Northvault origin, can read the unlocked vault key and passphrase as they are used.
- **Weak vault passphrases.** The KDF (PBKDF2-SHA256, 600,000 iterations) raises the cost of an offline guessing attack against the wrapped vault key, but a guessable passphrase can still be cracked offline by anyone who steals the vault envelope. Use a long, unique passphrase; the UI includes a strength meter and a 12-character minimum.
- **Cloud file downloads transit the server unencrypted.** Browsing a connected cloud account streams file bytes from the provider through the API to the browser over TLS; those files are *not* in the E2EE vault until the user uploads them to the vault. Metadata of browsed cloud files is likewise fetched by the API from the provider. Read access is strictly limited by OAuth scopes, but the server process briefly handles those bytes in memory.
- **No account recovery.** There is no email verification or password-reset flow by design (no email infrastructure is assumed). Losing the account password loses account access; losing the vault passphrase makes vault contents permanently unrecoverable — the server cannot reset it.
- **No MFA.** Sign-in is email + password only.
- **Audit durability.** Audit events are best-effort: if MongoDB is unavailable, an operation still succeeds and the event is lost (only `GET /api/v1/activity` surfaces the outage as `503 audit_unavailable`). The audit trail is an append-only activity feed, not tamper-evident logging; anyone with database access can alter it.
- **Deletion is logical.** Deleting a file removes the row and its ciphertext blob (best-effort). Backups and storage-media remnants may retain ciphertext until rotated/expired; it remains undecryptable without the vault key.
- **Mega is deliberately unsupported.** Mega has no official OAuth API for third-party apps. Integrating it would require collecting and storing users' Mega account passwords. Northvault will not do that.
- **Refresh token cookie scope.** The refresh endpoint and the rest of the API are on the same origin (`/api/v1/auth/refresh` vs `/api/v1/*`), so the cookie is sent to the API on every request; it is `HttpOnly` and only honoured by `/auth/refresh` and `/auth/logout`, which additionally require CSRF. A separate API hostname cannot narrow cookies by path across hosts.

---

## 4. Cryptography

All vault cryptography runs in the browser through the Web Crypto API (`frontend/lib/crypto.ts`). Nothing in this section is performed by, or sent in plaintext to, the server.

### 4.1 Primitives

| Purpose | Algorithm | Parameters |
| --- | --- | --- |
| Key derivation from vault passphrase | PBKDF2-HMAC-SHA256 | 600,000 iterations (accepted range 600,000–2,000,000), 128-bit random salt, 256-bit derived KEK |
| Vault key wrapping | AES-256-GCM | Random 96-bit IV, 128-bit tag |
| File key wrapping | AES-256-GCM | Random 96-bit IV, 128-bit tag |
| File metadata encryption | AES-256-GCM | Random 96-bit IV, 128-bit tag |
| File content encryption | AES-256-GCM | Random 96-bit IV, 128-bit tag |
| Randomness | `crypto.getRandomValues` | — |

Passphrases are Unicode-normalized to **NFC** before PBKDF2. Every AES-GCM call is bound to a fixed domain-separation constant as Additional Authenticated Data (AAD), so a ciphertext produced for one purpose cannot be replayed as another:

| Constant | Protects |
| --- | --- |
| `northvault:vault-key:v1` | Wrapping/unwrapping the VMK under the passphrase-derived KEK |
| `northvault:file-key:v1` | Wrapping/unwrapping a per-file key under the VMK |
| `northvault:file-content:v1` | File content ciphertext |
| `northvault:file-metadata:v1` | Encrypted metadata JSON |

Version/algorithm fields (`v: 1`, `alg: "AES-256-GCM"`, `kdf_algorithm: "PBKDF2-SHA256"`, `wrap_algorithm: "AES-256-GCM"`) are validated on both client and server; unknown versions are rejected rather than reinterpreted. Changing an AAD constant or envelope layout requires a new version identifier.

### 4.2 Key hierarchy

```
vault passphrase ──(PBKDF2-SHA256, 600k, 16-byte salt)──► KEK (256-bit, memory only)
KEK ──(AES-256-GCM, AAD "vault-key:v1", random 12-byte IV)──► wrapped VMK   [stored in PostgreSQL]

VMK (256-bit random, memory only while unlocked)
 └─ per file: random FK (256-bit)
      ├─ FK wrapped by VMK (AAD "file-key:v1", random IV)   → envelope.key_wrap / key_iv
      ├─ metadata JSON encrypted by FK (AAD "file-metadata:v1") → envelope.metadata_ct / metadata_iv
      └─ content encrypted by FK (AAD "file-content:v1")    → uploaded ciphertext body / content_iv
```

- A fresh VMK is generated at vault setup. Changing the vault passphrase unwraps the VMK with the old passphrase and re-wraps the *same* VMK under a new salt/IV/KEK — existing files are not re-uploaded or re-encrypted.
- Each uploaded file gets its own random FK, so renaming re-encrypts only the small metadata blob under the existing FK. Deleting the file row discards the wrapped FK.

### 4.3 Wire formats

**Vault key envelope** (`POST /api/v1/vault/initialize`, `PUT /api/v1/vault`), standard padded base64 in JSON:

| Field | Encoding | Decoded size |
| --- | --- | --- |
| `kdf_salt` | base64 | 16 bytes |
| `kdf_iterations` | integer | 600,000–2,000,000 |
| `wrap_iv` | base64 | 12 bytes |
| `wrapped_key` | base64 | 48 bytes (32-byte VMK + 16-byte GCM tag) |

**File envelope** (`FileEnvelope` in API JSON responses / `PUT`/`PATCH` payloads):

| Field | Encoding | Decoded size |
| --- | --- | --- |
| `v` | `1` | — |
| `alg` | `"AES-256-GCM"` | — |
| `key_wrap` | base64 | 48 bytes |
| `key_iv`, `content_iv`, `metadata_iv` | base64 | 12 bytes each |
| `metadata_ct` | base64 | 2–2304 bytes |

**Plaintext metadata JSON** (encrypted into `metadata_ct`): `{"name": string, "type": string, "size": integer}`. Limits: `name` 1–180 characters, `type` 1–160 characters, plaintext ≤ 2288 bytes (2304 minus the 16-byte tag). The client sets `size` to the plaintext byte length and verifies it after decryption. Standard base64 is validated for canonical encoding; decoders fail closed on non-canonical input.

**`X-Vault-Envelope` request/response header** (uploads and downloads): unpadded base64url of the compact JSON envelope with sorted keys (`alg, content_iv, key_iv, key_wrap, metadata_ct, metadata_iv, v`). Uploads send it alongside a raw `application/octet-stream` ciphertext body; downloads return the same envelope header so the client can decrypt the streamed body. The server caps the header at 8,192 characters and re-serializes its own canonical copy on download.

**Content size limits:** maximum plaintext per file is 100 MiB (`MAX_VAULT_FILE_BYTES`, mirrored by `MAX_UPLOAD_MB` on the server); the ciphertext limit is plaintext + 16 bytes. WebCrypto AES-GCM is one-shot in this design, so each file is encrypted/decrypted as a single buffer in the tab.

### 4.4 What the server validates

The API never attempts to decrypt anything. It validates envelope structure, canonical base64, decoded field lengths, iteration bounds, MIME `application/octet-stream` on upload, declared/actual ciphertext size (≥ 16 bytes and ≤ quota/limit) and that the stored blob's size still matches the recorded `ciphertext_size` at download time (mismatch → `409 file_corrupted`). Because AES-GCM integrity is end-to-end, a malicious server tampering with stored ciphertext or envelopes is detected by the browser as a decryption/integrity failure, not silently accepted.

---

## 5. Authentication and sessions

### 5.1 Account passwords

- Hashed with **Argon2id** (`argon2-cffi` `PasswordHasher`), 64 MiB memory, time cost 3, parallelism 4, 32-byte hash, 16-byte salt. Hashes are transparently re-hashed on login when parameters change (`needs_rehash`).
- Unknown-email logins run a dummy Argon2id verification to equalize timing.
- **Lockout:** 5 consecutive failures (`LOGIN_MAX_ATTEMPTS`) lock password login for 15 minutes (`LOGIN_LOCKOUT_MINUTES`) with `429 too_many_attempts`. Counters reset on success. (Per-account lockout, not per-IP rate limiting — put volumetric rate limiting at the edge/CDN if needed.)
- Changing the account password requires the current password and revokes every *other* session; the current session survives. Deleting the account requires the current password.

### 5.2 Tokens

- **Access token:** JWT signed with HS256 using `SECRET_KEY`; claims include `iss=northvault`, `aud=northvault-api`, `sub`, `sid` (session ID), `typ=access`, `jti`, `iat`, `exp` (default 15 minutes). It is returned in the JSON body only and held **in memory** by the frontend (`authApi`); it is never written to `localStorage`/`sessionStorage`. Every authenticated call sends `Authorization: Bearer …`, and the API checks the referenced session is unrevoked and unexpired on each request.
- **Refresh token:** signed JWT (`typ=refresh`, `sid`, `sub`, 14-day lifetime) delivered only as an `HttpOnly; Secure; SameSite` cookie scoped to `/api/v1/auth`, and stored server-side only as a SHA-256 hash. It rotates on every `/auth/refresh`: the previous hash is retained so that re-presenting a rotated token is detected and **revokes the whole session** (`session.refresh_reuse_detected` audit event, `401 refresh_reuse`).
- **Logout** revokes the session server-side and clears both cookies. Sessions can be listed and revoked individually or all others at once in Settings.
- A session JWT is invalidated immediately when its session row is revoked (checked on every request), regardless of the access token's remaining lifetime.

### 5.3 CSRF

Ambient cookie credentials are accepted only by `POST /api/v1/auth/refresh` and `POST /api/v1/auth/logout`. Both enforce a **session-bound double-submit check**: the `X-CSRF-Token` header must equal the readable `nv_csrf` cookie, and its SHA-256 hash must match the hash stored on the session row. All other authenticated endpoints require the explicit `Authorization` header, which browsers never attach cross-site automatically, and CORS allows only the configured frontend origin(s) with credentials.

The frontend persists its CSRF token in `localStorage["northvault.csrf"]` so a page reload can still call refresh; that token is useless without the `HttpOnly` refresh cookie, which script cannot read.

### 5.4 Cookies and cross-site deployment

`COOKIE_SECURE=true` is mandatory in production. `COOKIE_SAMESITE`:

- **`lax` (recommended):** frontend and API share a registrable domain (e.g. `app.example.com` + `api.example.com`). Cookies flow on the refresh `POST` because it is same-site. This is the most compatible with browsers that block third-party cookies.
- **`none`:** required when the frontend and API are on different sites (e.g. `*.vercel.app` calling `api.example.com`); requires `COOKIE_SECURE=true`. Safari's ITP and some privacy modes block cross-site cookies, so a custom domain pair with `lax` is strongly preferred.

`COOKIE_DOMAIN` may be set to a shared parent domain (e.g. `.example.com`); leave empty otherwise. CORS preflight is cached for 600 seconds and permits only the listed origins and headers.

### 5.5 Cloud account OAuth

- Authorization-code flow with **PKCE (S256)** and a single-use, random `state`. Only the SHA-256 of `state` is stored, together with the user ID, provider, Fernet-encrypted PKCE verifier, redirect URI and a 10-minute expiry; rows are consumed on callback (replay → `invalid_state`).
- Provider tokens (access, refresh, ID token) are serialized and encrypted at rest with `cryptography.fernet.MultiFernet` using `TOKEN_ENCRYPTION_KEY`. The newest key is tried first; decryption falls back to older keys, and tokens are transparently re-encrypted with the primary key when touched (rotation-friendly).
- **Read-only scopes only:**
  - Google Drive: `openid`, `email`, `profile`, `https://www.googleapis.com/auth/drive.readonly`
  - Dropbox: `account_info.read`, `files.metadata.read`, `files.content.read`
  - Microsoft OneDrive: `openid`, `profile`, `email`, `offline_access`, `User.Read`, `Files.Read`
- Provider/admin identifiers from clients (folder IDs, file IDs, page tokens) are format-validated before being placed into provider URLs; IDs are URL-encoded when building requests.
- When a provider rejects the stored grant (`invalid_grant`, 401 after refresh, missing/undecryptable token bundle), the connection is flagged `error`, the API answers `409 connection_expired` and the frontend offers a one-click **reconnect** (same read-only grant) or disconnect. No client secrets or tokens are ever returned to the browser.
- The OAuth redirect URI is `${PUBLIC_API_URL}/api/v1/connections/{provider}/callback`. A callback with an unknown provider or malformed parameters redirects to the frontend with a sanitized `status=error&reason=…` marker rather than rendering API JSON.

---

## 6. Application security controls

| Area | Control |
| --- | --- |
| Transport | HTTPS only in production (Caddy auto-TLS for API, Vercel TLS for frontend); HSTS `max-age=63072000; includeSubDomains; preload` on both; HTTP→HTTPS handled by Caddy/Vercel. |
| Frontend CSP | Per-request nonce CSP set in `frontend/proxy.ts` and echoed on every script tag: `default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic'; style-src 'self' 'nonce-…'; connect-src 'self' <API origin>; img-src 'self' data: blob:; font-src 'self'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'self' blob:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests`. In development only, `'unsafe-eval'` and `ws:`/`wss:` are added for React refresh. |
| Frontend headers | `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` (camera/mic/geo/payment/usb/etc. disabled), `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `X-DNS-Prefetch-Control: off`, HSTS in production; `X-Powered-By` disabled. |
| No inline styles | Components never use `style={…}` or inline event handlers; all styling is CSS Modules / `globals.css`, so `style-src` needs no `'unsafe-inline'`. |
| Third-party code | None. Fonts are self-hosted via `@fontsource-variable/*`; no analytics, tag managers or external CDNs. Axios/fetch targets only the configured API origin. |
| API headers | `X-Request-ID` (echoed or generated), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, restrictive `Permissions-Policy`, `Cache-Control: no-store` by default, HSTS in production; Uvicorn runs with `--no-server-header`. |
| Host & CORS | `TrustedHostMiddleware` with explicit `ALLOWED_HOSTS`; CORS allow-list only, credentials enabled, explicit methods/headers, no wildcard (`*` rejected at startup). |
| Input validation | Pydantic schemas with `extra="forbid"` on security-sensitive payloads; bounded string lengths; storage keys must match `uuid/uuid`; file IDs owned by the caller are always filtered by `user_id` (non-owned and missing IDs return the same 404). |
| Blob storage | Server-generated UUID keys under per-user directories; path resolution is checked to stay under the storage root; writes go to a temp file and are atomically renamed after size checks; hard size caps during streaming. |
| Quota accounting | Uploads/deletes lock the user row (`FOR UPDATE`) while updating `storage_used_bytes`; quota checked before commit; orphaned blobs removed on failure. |
| Error hygiene | Uniform JSON error shape `{detail, code, request_id}`; unhandled exceptions return a generic message with request ID and log details server-side only. `/docs`, `/redoc`, `/openapi.json` are disabled in production. |
| Secrets | `SECRET_KEY` ≥ 32 chars and placeholder markers rejected; invalid Fernet keys rejected; production fails closed (see §7). Logs never include tokens, passwords, envelopes or file bytes; request logging records method, path, status, duration and request ID only. |

---

## 7. Fail-closed production configuration

With `ENVIRONMENT=production` the API refuses to start unless all of the following hold (`backend/app/core/config.py`):

- `DEBUG=false`
- `SECRET_KEY` ≥ 32 characters and not containing placeholder markers (`example`, `change-me`, `changeme`, `replace-me`, `your-secret`, `dev-secret`)
- `TOKEN_ENCRYPTION_KEY` is one or more valid comma-separated Fernet keys
- `COOKIE_SECURE=true`; `COOKIE_SAMESITE=none` implies `COOKIE_SECURE=true`
- `FRONTEND_URL` and `PUBLIC_API_URL` are `https://` origins with no path/query/credentials
- every entry in `CORS_ORIGINS` is an explicit `https://` origin (never `*`)
- `DATABASE_URL` uses `postgresql+asyncpg://`
- `ALLOWED_HOSTS` is explicit (no `*`)
- `AUDIT_BACKEND=mongo` (the in-memory audit backend `memory` is for local testing only)

The frontend's CSP and HSTS are derived at build time from `NEXT_PUBLIC_API_URL` and `NODE_ENV`; a production build without `NEXT_PUBLIC_API_URL` simply omits the API origin from `connect-src` (the app cannot reach the API until rebuilt with it).

---

## 8. Key and secret rotation

| Secret | Rotation procedure | Effect |
| --- | --- | --- |
| Account password | Settings → Password (requires current password) | Other sessions revoked; vault stays unlockable with the same vault passphrase. |
| Vault passphrase | Settings → Vault passphrase (requires current account password; vault must be unlocked) | VMK re-wrapped under new KEK/salt; vault locks after the change; files untouched. |
| `TOKEN_ENCRYPTION_KEY` | Prepend a new Fernet key: `NEW,OLD` and restart the API. Existing provider tokens decrypt with `OLD` and are transparently re-encrypted with `NEW` when next refreshed/used. Once all connections have been touched or reconnected, drop `OLD`. | No user-visible disconnect if the key list is kept during transition. |
| `SECRET_KEY` | Replace with a new random value and restart. | All access and refresh JWTs become invalid: every user is signed out and must sign in again. Vault data is unaffected. |
| `POSTGRES_PASSWORD` / `MONGO_ROOT_PASSWORD` | Rotate in the database and `.env` together, then recreate affected containers. | Brief restart; no data loss. |
| Cloud provider client secrets | Rotate in the provider console and `.env`, recreate backend. | Existing connections keep working until provider revokes old secret; reconnect if refresh fails. |

Backups of the database and blob volume are as sensitive as the running system — with the provider-token key and refresh-token hashes — though vault contents remain end-to-end encrypted without the user's passphrase. Encrypt backups at rest and restrict access.

---

## 9. Verification performed

Locally executed and passing:

- Backend: `pytest` — 99 tests (auth flows, refresh rotation/reuse, CSRF, lockout, vault envelopes, upload/download/rename/delete, quota, connections/OAuth state, provider adapters with mocked HTTP, security headers, config validation, audit fallback, memory audit service). `ruff check` clean.
- Frontend: `eslint` clean, `tsc --noEmit` clean, `vitest` — 45 tests (crypto create/unlock/tamper/AAD/header round-trips/limits, API client refresh single-flight/401 retry/reconnect parsing, formatting/redirect helpers). `next build` succeeds.
- Live `next start` smoke test (production mode, `NEXT_PUBLIC_API_URL=http://localhost:8000`): `/`, `/login`, `/register`, `/setup-vault`, `/dashboard`, `/files`, `/connections`, `/connections/[id]`, `/activity`, `/settings` all return `200`; every script tag carries the per-request CSP nonce; nonces differ between requests; `X-Frame-Options: DENY`, HSTS, `nosniff`, referrer and permissions policies present; no `X-Powered-By`; no inline `style` attributes or event handlers in rendered HTML.
- Headless Chrome end-to-end run against the production build and local FastAPI process: sign-in, vault unlock, upload of seven sample files (metadata and content encrypted in the browser), download and decryption, rename with re-encrypted metadata, activity feed, and navigation across Overview, Encrypted files, Cloud accounts, Activity and Settings. No CSP violations occurred and the only console error was the expected `401` from the initial unauthenticated refresh probe. Screenshots in `docs/screenshots/` come from this run.
- Local runner (`run.bat`): Next dev server + FastAPI on SQLite with `AUDIT_BACKEND=memory` started successfully; `/health/ready` reported `database`, `audit_store` and `storage` as `ok`; register, vault initialize, authenticated upload with `X-Vault-Envelope`, list, download, rename, delete, activity feed, CSRF-protected refresh and logout all succeeded. Dev-server pages carried a CSP and `X-Frame-Options: DENY`.

Not executed yet (verify during provisioning):

- `docker compose build` / `up` and container health checks.
- Alembic migration against real PostgreSQL 17 (verified against SQLite only) and MongoDB 7 TTL/index setup.
- Real OAuth round-trips against Google, Dropbox and Microsoft (adapters tested with mocked HTTP only; provider credentials are not included in the repository).
- Automated browser end-to-end tests in CI; the browser run above was performed manually, and CI runs the backend and frontend test suites.
