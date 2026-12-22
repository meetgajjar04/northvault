# Northvault

**Zero-knowledge encrypted file vault and document manager.**

[![CI](https://github.com/meetgajjar04/northvault/actions/workflows/ci.yml/badge.svg)](https://github.com/meetgajjar04/northvault/actions/workflows/ci.yml)
[![Next.js 16](https://img.shields.io/badge/Next.js-16-000000?logo=nextdotjs)](https://nextjs.org)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.168-009688?logo=fastapi)](https://fastapi.tiangolo.com)
[![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)](https://www.python.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Northvault encrypts files in the browser with AES-256-GCM before a single byte reaches the
server. The API stores ciphertext, wrapped keys and account data — never plaintext, file names,
MIME types or the vault passphrase. Google Drive, Dropbox and OneDrive can be connected with
read-only OAuth scopes to browse and import documents. Mega is intentionally not supported.

![Northvault landing page](docs/screenshots/landing.png)

## Contents

- [Screenshots](#screenshots)
- [Features](#features)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Tests and checks](#tests-and-checks)
- [Security model](#security-model)
- [Deployment](#deployment)
- [Verification status](#verification-status)
- [Limitations and non-goals](#limitations-and-non-goals)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Screenshots

The screenshots below were captured from the production frontend build running against the local
API, using a demo account and sample documents. Cloud providers show **Not configured** because no
OAuth credentials are included in the repository.

| Overview | Encrypted files |
| --- | --- |
| ![Overview dashboard](docs/screenshots/dashboard.png) | ![Encrypted files](docs/screenshots/files.png) |

| Cloud accounts | Activity |
| --- | --- |
| ![Cloud accounts](docs/screenshots/connections.png) | ![Activity log](docs/screenshots/activity.png) |

| Settings | Vault setup |
| --- | --- |
| ![Settings](docs/screenshots/settings.png) | ![Vault setup](docs/screenshots/setup-vault.png) |

<details>
<summary>More screens: sign in and create account</summary>

| Sign in | Create account |
| --- | --- |
| ![Sign in](docs/screenshots/login.png) | ![Create account](docs/screenshots/register.png) |

</details>

## Features

| Area | What it does |
| --- | --- |
| Encrypted vault | Generates a random 256-bit vault master key (VMK) in the browser and wraps it with a key derived from the vault passphrase using PBKDF2-SHA256 (600,000 iterations) and AES-256-GCM. |
| Files | Drag-and-drop or pick files up to 100 MiB each. Every file gets a fresh 256-bit key that encrypts content and metadata separately. Download and decrypt locally, rename by re-encrypting metadata, delete permanently, search decrypted names and track quota. |
| Vault lifecycle | First-run setup, unlock gate, 15-minute idle auto-lock, manual lock, and passphrase changes that re-wrap the VMK without re-uploading files. |
| Accounts | Register, sign in/out, update profile, change password (revokes other sessions), review and revoke sessions, and delete the account. |
| Cloud connections | Read-only OAuth against Google Drive, Dropbox and OneDrive. Browse folders with breadcrumbs, filter, paginate, download files into the vault and reconnect when a provider rejects stored tokens. |
| Activity | Append-only audit trail stored in MongoDB with a 180-day TTL, filterable by category and grouped by day. Audit writes are best-effort and never block the requested operation. |
| Security | Short-lived access JWT held in memory only, rotating refresh token in an `HttpOnly` cookie with reuse detection, CSRF double-submit, Argon2id account passwords, Fernet-encrypted provider tokens, login lockout, strict per-request CSP nonce, HSTS and hardening headers. |
| UI | Custom "warm paper" design system built with CSS Modules and custom properties (no Tailwind, no inline styles). Self-hosted variable fonts (Fraunces, Instrument Sans, JetBrains Mono), accessible dialogs, toasts and keyboard navigation. |

## Architecture

```mermaid
flowchart LR
    subgraph Client["Browser"]
        UI["Next.js 16 UI"]
        Crypto["Web Crypto<br/>PBKDF2-SHA256 · AES-256-GCM"]
    end

    subgraph Server["VPS · Docker Compose"]
        Caddy["Caddy<br/>automatic TLS"]
        API["FastAPI"]
        PG[("PostgreSQL 17<br/>users · sessions · envelopes")]
        Mongo[("MongoDB 7<br/>activity log")]
        Blobs[("Volume<br/>ciphertext blobs")]
    end

    Cloud["Google Drive · Dropbox · OneDrive"]

    UI --> Crypto
    Crypto -- "ciphertext + wrapped keys" --> Caddy --> API
    API --> PG
    API --> Blobs
    API -. "best-effort audit" .-> Mongo
    API -- "read-only OAuth APIs" --> Cloud
```

- **The browser owns the keys.** The vault passphrase derives a key-encryption key (KEK) that
  unwraps the VMK. Each file has its own 256-bit key, wrapped by the VMK. Content and metadata are
  encrypted under that file key with separate AES-256-GCM operations and domain-separated AAD.
  The API stores only public KDF parameters and wrapped key envelopes.
- **The API is a zero-knowledge custodian for file data.** It validates envelopes and sizes,
  enforces quotas, stores opaque ciphertext blobs and tracks account/session state in PostgreSQL.
- **Audit events live in MongoDB.** Login, vault, file and connection events are recorded with
  hashed client IPs and never include file names or contents. If MongoDB is unavailable the app
  keeps working and the activity page reports the outage.
- **Cloud access is read-only.** Northvault requests only read scopes and can never modify, move or
  delete files in a connected provider account.

The full data model, request flows, API reference and cryptographic specification are in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`SECURITY.md`](SECURITY.md).

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | Next.js 16 (App Router), React 19, TypeScript 5.9, CSS Modules, `lucide-react`, `@fontsource-variable` |
| Backend | Python 3.12, FastAPI, Pydantic v2, SQLAlchemy 2 (async), Alembic, PyJWT, `argon2-cffi`, `cryptography` |
| Data stores | PostgreSQL 17, MongoDB 7, local filesystem blob storage |
| Cloud providers | Google Drive API v3, Dropbox API v2, Microsoft Graph (OneDrive) |
| Testing | pytest, pytest-asyncio, HTTPX/respx; Vitest; ESLint; Ruff; GitHub Actions |
| Deployment | Docker Compose + Caddy on a VPS, Vercel for the frontend |

## Repository layout

```text
.
├── run.bat                       Windows local test runner (no Docker/Postgres/Mongo required)
├── backend/
│   ├── app/
│   │   ├── api/routes/           auth, vault, files, connections, activity, health
│   │   ├── core/                 config, security, validators, errors, logging
│   │   ├── db/                   async engine/session, declarative base
│   │   ├── middleware/           request ID, security headers, access logging
│   │   ├── models/               SQLAlchemy entities, MongoDB document factory
│   │   ├── schemas/              Pydantic request/response models
│   │   └── services/             storage, audit, cloud provider adapters
│   ├── alembic/                  PostgreSQL/SQLite migrations
│   ├── tests/                    pytest suite (99 tests)
│   ├── Dockerfile                unprivileged runtime image
│   └── docker-entrypoint.sh      runs `alembic upgrade head`, then uvicorn
├── frontend/
│   ├── app/                      App Router pages, landing, auth, workspace routes
│   ├── components/               providers, UI primitives, auth and workspace views
│   ├── lib/                      API client, Web Crypto module, formatting, validation
│   ├── tests/                    Vitest unit tests (45 tests)
│   ├── proxy.ts                  per-request CSP nonce
│   └── next.config.ts            static security headers
├── database/
│   ├── postgres/                 Postgres image and init SQL
│   └── mongo/                    MongoDB image and TTL/index init script
├── docs/
│   ├── ARCHITECTURE.md           components, data model, API reference, crypto spec
│   ├── DEPLOYMENT.md             VPS + Vercel runbook, OAuth consoles, operations
│   └── screenshots/              application screenshots used in this README
├── scripts/generate_secrets.py   generates production secrets into `.env`
├── .github/workflows/ci.yml      backend and frontend CI
├── docker-compose.yml            Postgres, MongoDB, API and Caddy
├── Caddyfile
├── .env.example
├── SECURITY.md
└── README.md
```

## Quick start

### Prerequisites

- Python 3.12+
- Node.js 22.12+
- A current browser with Web Crypto (Chrome, Edge, Firefox or Safari)
- Docker is only needed for the full PostgreSQL + MongoDB stack

### Option A — Windows local runner (`run.bat`)

Double-click `run.bat` in File Explorer, or run it from a terminal in the project root:

```powershell
.\run.bat            # start both servers and open http://localhost:3000
.\run.bat nobrowser  # start both servers without opening a browser
```

On first run it creates `backend\.venv`, installs Python and npm dependencies if missing, and
starts:

| Service | URL | Runtime |
| --- | --- | --- |
| Web app | `http://localhost:3000` | Next.js dev server |
| API | `http://localhost:8000` (`/docs` available) | FastAPI + SQLite + in-memory audit log |

What to know:

- Test data and local secrets live in `backend\var\local\` (gitignored). Stop both server windows
  and delete that folder to reset everything.
- Close the two server windows to stop the app.
- Without provider credentials every cloud provider is shown as **Not configured**; the rest of
  the app works fully.
- This mode is for local testing only. Production rejects SQLite and `AUDIT_BACKEND=memory`.

Then open `http://localhost:3000`, create an account, choose a vault passphrase (12+ characters)
and upload, download, rename or delete files. API docs are at `http://localhost:8000/docs`.

#### Testing cloud connections locally (optional)

1. Register an OAuth app in the provider console and add the local redirect URI:

   | Provider | Local redirect URI | Environment variables |
   | --- | --- | --- |
   | Google Drive | `http://localhost:8000/api/v1/connections/google_drive/callback` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
   | Dropbox | `http://localhost:8000/api/v1/connections/dropbox/callback` | `DROPBOX_CLIENT_ID`, `DROPBOX_CLIENT_SECRET` |
   | OneDrive | `http://localhost:8000/api/v1/connections/onedrive/callback` | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT=common` |

   Scopes, consent-screen setup and test users are the same as for production — see
   [Cloud provider consoles](docs/DEPLOYMENT.md#4-cloud-provider-consoles-optional). Use a separate
   development OAuth app if possible.

2. Supply the credentials. Either create `backend\.env` (gitignored; the API reads it on start):

   ```dotenv
   GOOGLE_CLIENT_ID=...
   GOOGLE_CLIENT_SECRET=...
   DROPBOX_CLIENT_ID=...
   DROPBOX_CLIENT_SECRET=...
   MICROSOFT_CLIENT_ID=...
   MICROSOFT_CLIENT_SECRET=...
   MICROSOFT_TENANT=common
   ```

   or set the same names as PowerShell environment variables before running `.\run.bat`:

   ```powershell
   $env:GOOGLE_CLIENT_ID = "..."
   $env:GOOGLE_CLIENT_SECRET = "..."
   .\run.bat
   ```

   A provider becomes connectable only when both its client ID and secret are set. Configuring
   one provider is enough.

3. Restart `run.bat`, open `http://localhost:3000/connections` (use `localhost`, not
   `127.0.0.1`), click **Connect**, approve read-only access, then browse folders and download a
   file.

`run.bat` is not intended for production. For a real deployment, register the HTTPS redirect URIs
described in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

### Option B — Manual full stack (PostgreSQL + MongoDB)

**Backend**

```bash
cd backend
python -m venv .venv
source .venv/bin/activate          # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt

export ENVIRONMENT=development
export DATABASE_URL="postgresql+asyncpg://northvault:northvault@localhost:5432/northvault"
export MONGO_URL="mongodb://localhost:27017"
export MONGO_DB=northvault
export SECRET_KEY="$(python -c 'import secrets; print(secrets.token_urlsafe(48))')"
export TOKEN_ENCRYPTION_KEY="$(python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
export CORS_ORIGINS="http://localhost:3000"
export FRONTEND_URL="http://localhost:3000"
export PUBLIC_API_URL="http://localhost:8000"
export COOKIE_SECURE=false

alembic upgrade head
uvicorn app.main:app --reload --port 8000
```

**Frontend**

```bash
cd frontend
cp .env.example .env.local         # NEXT_PUBLIC_API_URL=http://localhost:8000
npm install
npm run dev
```

Open `http://localhost:3000` and create an account.

> **Windows note:** if the project path contains spaces, npm shims can fail. `run.bat` avoids
> them by invoking Node directly. For manual commands, call the tools through Node as well
> (`node node_modules/next/dist/bin/next dev`, `node node_modules/vitest/vitest.mjs run`, and so
> on) or keep the checkout in a path without spaces.

## Configuration

Copy [`.env.example`](.env.example) to `.env` for the Docker stack, and copy
[`frontend/.env.example`](frontend/.env.example) to `frontend/.env.local` for local frontend
development. Real `.env*` files are gitignored; `.env.example` files contain no credentials.

| Variable | Purpose |
| --- | --- |
| `ENVIRONMENT` | `production` enables fail-closed validation and secure cookie defaults. |
| `SECRET_KEY` | Signs access and refresh JWTs. Use at least 32 random characters. |
| `TOKEN_ENCRYPTION_KEY` | Fernet key(s) that encrypt stored OAuth token bundles. |
| `DATABASE_URL` | PostgreSQL DSN; production requires `postgresql+asyncpg://`. SQLite is allowed only outside production. |
| `AUDIT_BACKEND` | `mongo` in production. `memory` keeps audit events in process memory for local tests only. |
| `PUBLIC_API_URL` | Public HTTPS API origin; used to build OAuth redirect URIs. |
| `FRONTEND_URL` | Public frontend origin; OAuth callbacks redirect here. |
| `CORS_ORIGINS` | Comma-separated browser origins allowed to call the API with credentials. |
| `ALLOWED_HOSTS` | Accepted `Host` headers (TrustedHost middleware). |
| `COOKIE_SECURE`, `COOKIE_SAMESITE`, `COOKIE_DOMAIN` | Refresh cookie attributes; see [cookie guidance](docs/DEPLOYMENT.md#31-how-cookies-are-configured-read-if-login-doesnt-stick). |
| `MAX_UPLOAD_MB`, `DEFAULT_STORAGE_QUOTA_MB` | Per-file ciphertext limit and per-user quota. |
| `GOOGLE_CLIENT_ID/SECRET`, `DROPBOX_CLIENT_ID/SECRET`, `MICROSOFT_CLIENT_ID/SECRET/TENANT` | Optional OAuth app credentials. A provider is enabled only when its ID and secret are both set. |
| `NEXT_PUBLIC_API_URL` | Frontend build-time API origin. It is inlined into the client bundle and CSP; rebuild after changing it. |

The complete reference, including fail-closed production checks, is in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#6-configuration-reference) and [`.env.example`](.env.example).

## Tests and checks

GitHub Actions runs both suites on every push and pull request (see
[`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

| Suite | Command | Result |
| --- | --- | --- |
| Backend tests | `pytest` from `backend/` (install `requirements-dev.txt` first) | 99 passed |
| Backend lint | `ruff check app tests alembic` from `backend/` | clean |
| Alembic migration | `alembic upgrade head`, `downgrade base`, `upgrade head` against SQLite | passes |
| Frontend lint | `npm run lint` from `frontend/` | clean |
| Frontend typecheck | `npm run typecheck` from `frontend/` | clean |
| Frontend unit tests | `npm test` from `frontend/` | 45 passed |
| Production build | `npm run build` from `frontend/` | succeeds (13 routes) |

What the tests cover:

- **Backend (99 tests):** authentication and refresh rotation/reuse detection, CSRF, lockout,
  profile/password/session/account management, vault envelopes and key rotation, file
  upload/list/download/rename/delete and quota enforcement, OAuth state and callback handling,
  provider adapters against mocked Google/Dropbox/Microsoft HTTP, security headers and CSP,
  production config guards, audit fallback and the memory audit service.
- **Frontend (45 tests):** vault creation/unlock, wrong passphrase and tamper detection, envelope
  AAD binding and header round-trips, file limits, API client refresh single-flight, 401 retry,
  reconnect-provider parsing, formatting and navigation helpers.
- **Browser flow:** see [Verification status](#verification-status).

## Security model

- **Zero-knowledge vault.** The server stores public KDF parameters and a wrapped vault key. The
  vault passphrase, derived key, unwrapped vault key, per-file keys, file names, MIME types and
  contents never reach the API.
- **Layered keys.** Vault passphrase → PBKDF2-SHA256 (600,000 iterations, random 128-bit salt) →
  KEK → unwraps a random 256-bit VMK. Each file gets a fresh 256-bit key that encrypts content and
  metadata separately; the file key is wrapped by the VMK. Every encryption uses AES-256-GCM with a
  fresh 96-bit IV and domain-separated AAD.
- **Metadata privacy.** The API sees ciphertext size, timestamps and random storage keys. File
  size is approximate plaintext size plus fixed authentication overhead, which is unavoidable for
  quota accounting.
- **Sessions.** A 15-minute access JWT lives only in JavaScript memory. The refresh token is an
  `HttpOnly`, `Secure`, path-scoped cookie rotated on every refresh; reuse revokes the session.
  State-changing authenticated requests require the CSRF token.
- **Server hardening.** Argon2id password hashes, five-attempt login lockout, Fernet-encrypted
  OAuth tokens with `MultiFernet` rotation, fail-closed production config, TrustedHost, explicit
  CORS allow-list, strict security headers and a per-request CSP nonce. No third-party scripts,
  analytics or external font CDNs.
- **Read-only cloud access.** Only read scopes are requested; Northvault can never modify or
  delete files in a connected cloud account.

Read [`SECURITY.md`](SECURITY.md) for the threat model, accepted limitations, cryptography
details, key rotation and vulnerability reporting.

## Deployment

- **Frontend:** deploy `frontend/` to Vercel with `NEXT_PUBLIC_API_URL=https://api.yourdomain.com`
  set before building. Use a custom domain so the frontend and API can share a registrable domain
  and `COOKIE_SAMESITE=lax`.
- **Backend:** on a VPS, copy the repository, run
  `python scripts/generate_secrets.py --write .env` (or edit `.env` and fill the secrets), then
  `docker compose up -d --build`. Caddy obtains and renews TLS certificates for `API_DOMAIN`.
- **Provider OAuth:** register the HTTPS callback URIs
  `https://api.yourdomain.com/api/v1/connections/<provider>/callback` in each provider console and
  put the client IDs/secrets in `.env`.

Step-by-step DNS, environment, provider console, backup, key rotation and troubleshooting
instructions are in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Verification status

Verified locally in this repository:

- Backend tests (99 passed), Ruff, and Alembic upgrade/downgrade/upgrade against SQLite.
- Frontend lint, typecheck, unit tests (45 passed) and production build (`next build`).
- Production frontend build served with `next start`: all routes return 200 with a fresh CSP
  nonce per request, expected security headers, no `X-Powered-By`, and no inline style attributes
  or inline event handlers. A headless Chrome session against this build and the running FastAPI
  server completed registration, vault setup, encrypted upload of seven files, download,
  rename, activity feed and all workspace pages with no CSP violations or console errors beyond
  the expected `401` from the initial unauthenticated refresh probe.
- Windows local runner (`run.bat`): `/health/ready` reports `database`, `audit_store` and
  `storage` as `ok`; register, vault initialize, upload, list, download, rename, delete, activity,
  CSRF-protected refresh and logout complete successfully.

Not yet exercised here (verify during provisioning):

- `docker compose build` / `up`, the Caddy TLS front, and container health checks.
- Alembic migrations and application flows against real PostgreSQL 17 and MongoDB 7 (tests and
  local runner use SQLite; provider HTTP is mocked in tests).
- Live OAuth round-trips with Google Drive, Dropbox and Microsoft OneDrive.
- Automated browser end-to-end tests wired into CI. The browser flow above was run manually; the
  repository's automated UI tests are the Vitest unit suite.

## Limitations and non-goals

- **Mega is not supported.** Mega has no official OAuth API for third-party apps; integrating it
  would require collecting and storing a Mega email and password. Northvault will not do that.
  Download files from Mega yourself and upload them to the encrypted vault if you need them there.
- **No password or passphrase recovery.** There is no email verification or reset flow, and the
  vault passphrase cannot be recovered by anyone, including the operators. Keep an offline copy.
- **No MFA.** Sign-in is email and password; sessions can be reviewed and revoked from Settings.
- **100 MiB file limit.** Web Crypto AES-GCM is one-shot in this design, so each file is
  encrypted and decrypted as a single in-memory buffer.
- **Best-effort audit log.** Events are lost if MongoDB is unavailable, and database
  administrators can alter the collection; it is an activity feed, not tamper-evident logging.
- **Account email is immutable.** Changing the sign-in email is not available from Settings.
- **No cloud writes.** Connected cloud drives are read-only by design.

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Components, data model, request flows, API reference, cryptography, configuration, frontend structure, testing |
| [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) | VPS and Vercel deployment, Caddy/TLS, provider OAuth apps, operations, backups, key rotation, troubleshooting |
| [`SECURITY.md`](SECURITY.md) | Threat model, assets and trust boundaries, controls, cryptographic specification, secret rotation, verification |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Local setup, checks, commit conventions and pull request expectations |
| [`.env.example`](.env.example) | Backend and Compose environment template |

## Contributing

Issues and pull requests are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first. For
security reports, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue.

## License

Released under the [MIT License](LICENSE).
