# Deployment Guide

Northvault deploys in two parts:

1. **Backend stack on a VPS** with Docker Compose — Caddy (automatic TLS) → FastAPI → PostgreSQL 17 + MongoDB 7 + an encrypted-blob volume.
2. **Frontend on Vercel** — the Next.js 16 app in `frontend/`.

> **Status of these instructions:** the Compose files, Dockerfiles, Caddyfile and `.env.example` were written and reviewed carefully, and the backend and frontend were verified locally (tests, lint, typecheck, production build, `next start` header/CSP check and a headless Chrome flow). **Docker was not available during initial verification**, so `docker compose up` has not been executed end-to-end. Follow the [post-provisioning checklist](#10-post-provisioning-checklist) right after the first deployment and fix anything it surfaces before inviting users. Steps that depend on third-party consoles (DNS, OAuth providers, Vercel) are described from their documented behaviour and should be double-checked against their current UI.

---

## 1. Topology and prerequisites

| Piece | Where | Notes |
| --- | --- | --- |
| `frontend` | Vercel project (root directory `frontend`) | Static/SSR Next.js. Needs only `NEXT_PUBLIC_API_URL` at build time. |
| `caddy` | VPS, ports 80 and 443 (TCP + UDP) | Only container with published ports. Automatic Let's Encrypt TLS for `API_DOMAIN`. |
| `backend` | VPS, Compose network | `uvicorn` behind Caddy; runs `alembic upgrade head` on start. |
| `postgres` | VPS, internal network only, `postgres_data` volume | Relational state. |
| `mongo` | VPS, internal network only, `mongo_data` volume | Audit log (optional for core flows, required for `/activity`). |
| `backend_storage` volume | VPS | Encrypted file blobs. Not published anywhere. |

**VPS sizing:** Ubuntu 22.04/24.04 LTS (or similar), Docker Engine 24+ with the Compose v2 plugin, a non-root sudo user, 2 vCPU / 4 GB RAM minimum, and disk sized for: expected stored ciphertext + `DEFAULT_STORAGE_QUOTA_MB` × users + database + backups + headroom. TLS needs inbound 80/443; restrict SSH to trusted addresses.

**Domains:** the strongly recommended layout is one registrable domain with two subdomains:

| Purpose | Example | Points to |
| --- | --- | --- |
| Frontend | `app.example.com` | Vercel project (CNAME `cname.vercel-dns.com`) |
| API | `api.example.com` | VPS public IPv4 `A` record (and `AAAA` if you have IPv6) |

With both on `example.com`, refresh cookies are **same-site** and can use `SameSite=Lax`. If you leave the frontend on a `*.vercel.app` hostname instead, you must use `SameSite=None` cookies and accept that Safari/ITP and some privacy modes block them — some users will be unable to stay signed in. Prefer the custom subdomain.

`PUBLIC_API_URL` must be exactly `https://api.example.com` (origin only, no trailing slash or path). It determines the browser's API base URL, the CSP `connect-src` entry, and the OAuth redirect URIs.

---

## 2. Prepare the VPS

```bash
# As the deploy user on the server
sudo apt-get update && sudo apt-get install -y git python3 ca-certificates curl
# Install Docker Engine + Compose plugin from Docker's official repository for your distro
# (https://docs.docker.com/engine/install/). Verify:
docker --version && docker compose version

# Firewall: allow SSH, HTTP, HTTPS (and HTTP/3 UDP 443 if desired)
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw enable

git clone <your-repository-url> /opt/northvault
cd /opt/northvault
```

Create the DNS records (`api.example.com` → VPS IP) **before** starting Caddy so certificate issuance succeeds on the first try. Confirm with `dig +short api.example.com` from your workstation.

---

## 3. Configure `.env` on the VPS

```bash
cd /opt/northvault
cp .env.example .env
python3 scripts/generate_secrets.py --write .env
```

`generate_secrets.py --write .env` fills **only empty** keys: `SECRET_KEY`, `TOKEN_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, `MONGO_ROOT_PASSWORD` (and creates `.env` from `.env.example` if missing). It never overwrites existing secrets. Re-running it is safe.

Now edit `.env` and set the non-secret deployment values. Minimum changes from the template:

| Variable | Set to | Why |
| --- | --- | --- |
| `API_DOMAIN` | `api.example.com` | Caddy site address / TLS certificate. |
| `FRONTEND_URL` | `https://app.example.com` | Where OAuth callbacks redirect the browser. Must be HTTPS in production. |
| `PUBLIC_API_URL` | `https://api.example.com` | Must equal `https://${API_DOMAIN}`. Used for OAuth redirect URIs. |
| `CORS_ORIGINS` | `https://app.example.com` | Exact browser origin(s) of the frontend, comma-separated. No trailing slash, no `*`. |
| `ALLOWED_HOSTS` | `api.example.com,localhost,127.0.0.1` | Keep `localhost,127.0.0.1` for the container healthcheck. |
| `COOKIE_SECURE` | `true` | Required in production. |
| `COOKIE_SAMESITE` | `lax` | Same registrable domain (recommended). Use `none` only for cross-site frontends. |
| `COOKIE_DOMAIN` | *(empty)* | Leave empty unless subdomains must share the cookie; then `.example.com`. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | from Google (optional) | Leave empty to show the provider as not configured. |
| `DROPBOX_CLIENT_ID` / `DROPBOX_CLIENT_SECRET` | from Dropbox (optional) | Same. |
| `MICROSOFT_CLIENT_ID` / `MICROSOFT_CLIENT_SECRET` | from Microsoft (optional) | Same. |
| `MICROSOFT_TENANT` | `common` (or tenant id/domain) | `common` allows work, school and personal Microsoft accounts. |

Optional tuning: `ACCESS_TOKEN_MINUTES` (default 15), `REFRESH_TOKEN_DAYS` (14), `LOGIN_MAX_ATTEMPTS` (5), `LOGIN_LOCKOUT_MINUTES` (15), `MAX_UPLOAD_MB` (100), `DEFAULT_STORAGE_QUOTA_MB` (5120), `AUDIT_RETENTION_DAYS` (180), `UVICORN_WORKERS` (2).

Notes:

- The backend container receives `.env` via `env_file`, and Compose overrides `ENVIRONMENT=production`, `DATABASE_URL` (pointing at the `postgres` service), `MONGO_URL` (pointing at `mongo`), `MONGO_DB`, `STORAGE_DIR`, and `AUTO_CREATE_TABLES=false`.
- With `ENVIRONMENT=production` the API fails closed at startup on weak `SECRET_KEY`, invalid `TOKEN_ENCRYPTION_KEY`, `COOKIE_SECURE=false`, `DEBUG=true`, non-HTTPS URLs/CORS origins, a non-PostgreSQL database URL, or wildcard `ALLOWED_HOSTS`. Check logs if the container restarts.
- `.env` contains live secrets. Restrict it (`chmod 600 .env`), never commit it (`.gitignore` excludes `.env*` except examples), and keep an encrypted copy in a password manager/secret store.

### 3.1 How cookies are configured (read if login doesn't stick)

- `nv_refresh` cookie attributes: `HttpOnly`, `Secure`, `Path=/api/v1/auth`, `SameSite=${COOKIE_SAMESITE}`, optional `Domain=${COOKIE_DOMAIN}`.
- Same-site setup (`app.example.com` + `api.example.com`): `COOKIE_SAMESITE=lax`, `COOKIE_DOMAIN=` empty. This is the most compatible choice.
- Cross-site setup (`foo.vercel.app` + `api.example.com`): `COOKIE_SAMESITE=none` and `COOKIE_SECURE=true`. The API refuses `SameSite=None` without `Secure`. Some browsers will still block the cookie; if users report being bounced to `/login`, move the frontend to a custom subdomain of your API's registrable domain.
- `COOKIE_DOMAIN=.example.com`: only needed if you deliberately share cookies across subdomains; with a shared parent domain it also works with `SameSite=Lax`. Usually leave it empty.

---

## 4. Cloud provider consoles (optional)

Provider buttons appear working only when both the client ID and secret are non-empty. The redirect URI is always:

```
https://api.example.com/api/v1/connections/<provider>/callback
```

where `<provider>` is `google_drive`, `dropbox`, or `onedrive` (lowercase). After changing provider credentials, recreate the backend container (`docker compose up -d --force-recreate backend`).

### 4.1 Google Drive (`google_drive`)

1. In [Google Cloud Console](https://console.cloud.google.com/) create or select a project.
2. **APIs & Services → Library:** enable **Google Drive API**.
3. **OAuth consent screen:** configure an External user type, app name, support email and developer contact. Add scopes `openid`, `email`, `profile`, and `https://www.googleapis.com/auth/drive.readonly`. While the app is in *Testing*, add each Google account that will connect as a **test user** (up to 100). Publishing to external users requires Google's verification for the restricted `drive.readonly` scope.
4. **Credentials → Create credentials → OAuth client ID → Web application:**
   - Authorized redirect URI: `https://api.example.com/api/v1/connections/google_drive/callback`
   - Copy the client ID and client secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
5. Behaviour: browses **My Drive** and shared drives with `drive.readonly`. Google Docs/Sheets/Slides/Drawings have no binary content and are exported on download (PDF, XLSX, PPTX, PNG respectively).

### 4.2 Dropbox (`dropbox`)

1. In the [Dropbox App Console](https://www.dropbox.com/developers/apps) create an app: **Scoped access**, with **Full Dropbox** access (choose *App folder* only if browsing a single dedicated app folder is acceptable).
2. **Permissions** tab: enable `account_info.read`, `files.metadata.read`, `files.content.read`. Leave every write/delete permission disabled. Submit the permissions change if the console asks.
3. **Settings** tab:
   - Add redirect URI: `https://api.example.com/api/v1/connections/dropbox/callback`
   - Copy **App key** → `DROPBOX_CLIENT_ID`, **App secret** → `DROPBOX_CLIENT_SECRET`.
4. Behaviour: Dropbox scopes are requested exactly as enabled on the app; a mismatch surfaces as a connection failure (`connect_failed`) in the UI.

### 4.3 Microsoft OneDrive (`onedrive`)

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/) (or Azure portal) go to **App registrations → New registration**.
2. Supported account types: choose the option that includes personal Microsoft accounts and organizational accounts if you use `MICROSOFT_TENANT=common` (e.g. *Accounts in any organizational directory and personal Microsoft accounts*). For a single tenant set `MICROSOFT_TENANT` to that tenant ID or verified domain.
3. **Redirect URI:** platform **Web**, URL `https://api.example.com/api/v1/connections/onedrive/callback`.
4. **Certificates & secrets → Client secrets:** create one and copy its **value** immediately to `MICROSOFT_CLIENT_SECRET`. Copy the **Application (client) ID** to `MICROSOFT_CLIENT_ID`.
5. **API permissions:** Microsoft Graph delegated permissions `openid`, `profile`, `email`, `offline_access`, `User.Read`, `Files.Read` (these are the scopes the adapter requests: `openid profile email offline_access User.Read Files.Read`). `Files.Read` is read-only. Organizations may require an admin to consent for the tenant; personal accounts consent individually.
6. Behaviour: browses the user's OneDrive through Microsoft Graph.

### 4.4 Mega is not supported

Mega has no official OAuth API for third-party applications. An integration would need the user's Mega email and password stored or proxied by the server, which contradicts Northvault's model. The `/connections` page explains this; there is no `mega` adapter or configuration.

---

## 5. Start the backend stack

```bash
cd /opt/northvault
docker compose config -q          # validates interpolation; fix missing values
docker compose up -d --build
docker compose ps                 # postgres/mongo/backend should become healthy; caddy running
docker compose logs -f backend    # expect "Started server process", "Connected to MongoDB audit database", "Northvault API 1.0.0 started (env=production)"
```

What happens on first start:

1. `postgres` initializes (`database/postgres/init/01-timezone.sql` sets the DB timezone to UTC) and `mongo` initializes (`database/mongo/init/01-activity-indexes.js` creates the collection + indexes).
2. `backend`'s entrypoint runs `alembic upgrade head` against PostgreSQL, creating all tables/indexes (`alembic/versions/0001_initial.py`). Set `NORTHVAULT_SKIP_MIGRATIONS=1` in the container environment only if you run migrations separately.
3. `uvicorn` starts with `--proxy-headers --forwarded-allow-ips "*"`, 2 workers by default, `--no-server-header`, read-only root filesystem with a 64 MB `/tmp` tmpfs.
4. `caddy` waits for the backend healthcheck, obtains a certificate for `API_DOMAIN`, and proxies HTTPS to `backend:8000`.

Verify from your workstation:

```bash
curl -sS https://api.example.com/health/live
curl -sS https://api.example.com/health/ready
curl -sSI https://api.example.com/health/live | grep -iE 'strict-transport|content-type|server|x-powered|x-frame|x-request'
```

Expected: `{"status":"ok",...}`, `{"status":"ready","checks":{...}}` (all checks `ok`), HSTS present, no `Server` (Caddy strips it) and no `X-Powered-By`.

---

## 6. Deploy the frontend on Vercel

1. **Import** the repository in Vercel. Set **Root Directory** to `frontend` (important: `package.json` lives there). Framework preset: Next.js. Node.js: 22.x.
2. **Environment variables** (Production and Preview):

   | Name | Value |
   | --- | --- |
   | `NEXT_PUBLIC_API_URL` | `https://api.example.com` |

   No secrets belong in the frontend. Do not set `NEXT_PUBLIC_*` values that you would not ship to a browser.
3. **Deploy.** The default build command `npm run build` (or `next build`) is correct. `NEXT_PUBLIC_API_URL` is inlined into the client bundle **and** into the CSP `connect-src` generated by `proxy.ts`, and `NODE_ENV=production` enables HSTS. **After changing `NEXT_PUBLIC_API_URL` you must trigger a new deployment**; editing the variable alone does not update already-built output.
4. **Domain:** add `app.example.com` in Vercel → Domains and create the DNS record it shows (typically `CNAME app → cname.vercel-dns.com`). Update `FRONTEND_URL` and `CORS_ORIGINS` in the VPS `.env` if the domain differs from what you configured, then `docker compose up -d --force-recreate backend`.
5. **Preview deployments:** each preview gets a unique `*.vercel.app` origin. Preview builds can reach the API only if that origin is listed in `CORS_ORIGINS` (exact origins, no wildcards) — simplest is to test against the production frontend or add specific stable preview/custom domains. Preview origins also cannot use the `SameSite=Lax` refresh cookie; see §3.1 if you rely on previews.
6. **Security headers on Vercel:** `next.config.ts` sets static headers (`X-Frame-Options`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, COOP/CORP, HSTS in production, no `X-Powered-By`) and `proxy.ts` sets the nonce CSP on document responses. Do not add conflicting `Content-Security-Policy` headers in `vercel.json`.

Verify from your workstation:

```bash
curl -sSI https://app.example.com/ | grep -iE 'content-security-policy|x-frame-options|strict-transport|referrer-policy|x-content-type|x-powered'
curl -sSI https://app.example.com/ | grep -i 'content-security-policy' | grep -o "connect-src[^;]*"
```

`connect-src` must include `https://api.example.com`, and two consecutive requests must carry different nonces.

---

## 7. First-run acceptance test (browser)

1. Open `https://app.example.com`, register an account, and set a vault passphrase (≥ 12 characters). Note that the account password and vault passphrase are separate and neither can be recovered by the operator.
2. Upload a small file. In browser devtools → Network, confirm the upload request body is binary gibberish and the `X-Vault-Envelope` header is base64url; the file name does not appear in any request URL, header or body. Confirm `Authorization: Bearer …` is sent and no token appears in `localStorage` (only `northvault.csrf`).
3. Download the file and confirm contents match. Rename it, reload the page, unlock the vault with the passphrase and confirm the new name persists. Delete it.
4. Lock the vault from the top bar and confirm `/files` prompts for the passphrase. Wait 15 idle minutes (or reload) and confirm auto-lock.
5. Reload the page while signed in: the app should silently refresh using the `nv_refresh` cookie (devtools → Application → Cookies shows it `HttpOnly`, `Secure`, `SameSite=Lax`).
6. Open Settings: update the profile name, change the account password (confirm other sessions are revoked), review sessions, change the vault passphrase and confirm the old passphrase no longer unlocks and files remain readable with the new one.
7. Connect Google Drive / Dropbox / OneDrive if configured, browse a folder, go back with breadcrumbs, and download a file. Revoke access in the provider's account settings and confirm the connection surfaces the reconnect banner on next use; reconnect or disconnect.
8. Open Activity and confirm the events above appear grouped by day, with the filters working.
9. Sign out; confirm `/dashboard` redirects to `/login`.
10. Delete a throwaway account from Settings → Delete account and confirm it returns to `/login` and can no longer authenticate.

---

## 8. Operations

### Logs and health

```bash
docker compose ps
docker compose logs -f --tail=100 backend
docker compose logs -f --tail=100 caddy
curl -fsS https://api.example.com/health/ready
```

Backend logs are JSON lines with `request_id`, `method`, `path`, `status`, `duration_ms`. They never contain tokens, passphrases, envelopes or file contents. If Caddy cannot get a certificate, verify DNS `A/AAAA` for `API_DOMAIN` and that ports 80/443 are open and not used by another web server on the host.

### Updating

```bash
cd /opt/northvault
# 1. Back up first (see §9)
git pull
docker compose up -d --build
docker compose ps
```

New Alembic migrations run automatically at backend start. The frontend redeploys automatically from the connected branch on Vercel; rebuild it whenever `NEXT_PUBLIC_API_URL` changes.

### Resource and hardening defaults already in Compose

- Only Caddy publishes ports; PostgreSQL, MongoDB and the API are reachable only on the internal/edge Docker networks.
- Backend runs as uid 10001 (`northvault`), with `read_only: true`, a tmpfs `/tmp`, `no-new-privileges:true`, and JSON log rotation (10 MB × 5 files per service).
- Caddy mounts its config read-only; database images are pinned major versions with init scripts baked in.

Optional further hardening: add host firewall rules limiting SSH, enable unattended upgrades, add off-box log shipping, and add a rate limiter in front of the API for volumetric abuse (application-level login lockout is per-account).

---

## 9. Backups, restore and key management

Everything valuable on the VPS lives in four places: `postgres_data` (accounts, sessions, vault envelopes, file envelopes, connections), `mongo_data` (audit log, lower value), `backend_storage` (ciphertext blobs), and `.env` (secrets). Blob filenames and DB rows must stay consistent, so take DB and storage backups from the same maintenance window; for stricter consistency, stop the stack briefly (`docker compose stop backend`) during the copy.

> **Encrypt backups.** Backups contain provider tokens (Fernet-encrypted), session hashes and ciphertext. Without `TOKEN_ENCRYPTION_KEY`, provider connections cannot be restored; without the users' vault passphrases the file contents remain undecryptable regardless. Without PostgreSQL and blobs together, files cannot be served.

### PostgreSQL

```bash
set -a; . ./.env; set +a
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom \
  | gzip > "backup-pg-$(date +%F-%H%M).dump.gz"

# Restore into a fresh stack:
# gunzip -c backup-pg-YYYY-MM-DD-HHMM.dump.gz | docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists
```

### MongoDB

```bash
set -a; . ./.env; set +a
docker compose exec -T mongo sh -c 'mongodump --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db "$MONGO_INITDB_DATABASE" --archive --gzip' \
  > "backup-mongo-$(date +%F-%H%M).archive.gz"

# Restore:
# gunzip -c backup-mongo-YYYY-MM-DD-HHMM.archive.gz | docker compose exec -T mongo sh -c 'mongorestore --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip'
```

### Encrypted blob volume

```bash
docker run --rm \
  -v northvault_backend_storage:/data:ro \
  -v "$PWD:/backup" \
  alpine:3.20 tar czf "/backup/backup-storage-$(date +%F-%H%M).tar.gz" -C /data .

# Restore into an empty volume:
# docker run --rm -v northvault_backend_storage:/data -v "$PWD:/backup:ro" alpine:3.20 \
#   sh -c 'rm -rf /data/* && tar xzf /backup/backup-storage-YYYY-MM-DD-HHMM.tar.gz -C /data'
```

If `docker compose` was started from a different directory, the volume name may be prefixed (e.g. `northvault_backend_storage`); check `docker volume ls`.

Also back up `.env` to a password manager (not to the same server). Schedule these scripts via cron/systemd timers, ship backups off-site, and **test a restore** into a scratch stack periodically. After restoring the database and storage volume together, all accounts, vault envelopes and files work with existing user passwords/passphrases.

---

## 10. Post-provisioning checklist

Run through this immediately after the first real deployment, because the Compose stack has not been exercised in this environment:

- [ ] `docker compose config -q` is clean and `docker compose ps` shows `postgres`, `mongo`, `backend` healthy and `caddy` running.
- [ ] `docker compose logs backend` shows the Alembic upgrade completing and the app starting in `production` with no configuration errors.
- [ ] `GET https://api.example.com/health/live` → 200 `status: ok`.
- [ ] `GET https://api.example.com/health/ready` → 200 `status: ready` with `checks.database`, `checks.audit_store` and `checks.storage` all `ok`.
- [ ] TLS certificate issued for `API_DOMAIN`; HTTP redirects to HTTPS; HSTS present; `Server` and `X-Powered-By` absent.
- [ ] `GET https://api.example.com/docs` and `/openapi.json` return 404 (production).
- [ ] CORS preflight succeeds from the exact frontend origin and fails from any other origin.
- [ ] Frontend loads, CSP header present with a nonce and `connect-src` containing `https://api.example.com`; no CSP violations in the browser console.
- [ ] Register → setup vault → upload → download → rename → delete → unlock → activity all succeed in a real browser; cookies show `HttpOnly; Secure; SameSite=Lax` (or `None` if cross-site).
- [ ] Account password change and vault passphrase change both work; old values fail.
- [ ] Each configured OAuth provider connects, lists files and downloads one; unconfigured providers show as not configured; Mega is shown as unsupported.
- [ ] Provider revoked in its console → browsing returns an error banner with a reconnect action (not a crash).
- [ ] Stop `mongo` temporarily: upload/download still work, `/activity` shows the unavailable notice; start `mongo` again.
- [ ] Restart the VPS (or `docker compose restart`): everything comes back healthy, data persists.
- [ ] Backup commands produce non-empty archives; restore drill succeeds.
- [ ] `.env` permissions restricted; secrets stored off-box; repository contains no secrets.

---

## 11. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `backend` restarts immediately; logs show a validation error from `app.core.config` | A production guard failed: weak `SECRET_KEY`, invalid Fernet key, `COOKIE_SECURE=false`, non-HTTPS `FRONTEND_URL`/`PUBLIC_API_URL`/CORS origin, `DEBUG=true`. | Correct `.env`; regenerate secrets with the script; recreate backend. |
| Caddy can't obtain a certificate | DNS for `API_DOMAIN` not pointing at the VPS, ports 80/443 blocked, or another web server bound to them. | Fix DNS/firewall; `docker compose logs caddy`. |
| `502 Bad Gateway` from the API domain | Backend unhealthy or not started (depends_on healthcheck). | `docker compose ps`, `docker compose logs backend`. |
| Browser shows CORS error | Frontend origin missing from `CORS_ORIGINS` (scheme/host/port must match exactly) or you used `localhost` vs `127.0.0.1` interchangeably. | Add the exact origin to `.env`; `docker compose up -d --force-recreate backend`. |
| Sign-in appears to succeed, then immediately bounces to `/login` | Refresh cookie rejected: cross-site frontend with `SameSite=Lax` (or `None` blocked by browser), wrong `COOKIE_DOMAIN`, or `NEXT_PUBLIC_API_URL` pointing at an origin different from where cookies are set. | Use `app.example.com` + `api.example.com` with `SameSite=Lax`; or `SameSite=None` + `COOKIE_SECURE=true`; ensure both sides use `https://api.example.com` exactly. |
| OAuth callback redirects to `?status=error&reason=invalid_state` | State expired (> 10 minutes), was replayed, or the API hostname differs between authorize and callback (cookie/DB mismatch shouldn't occur, but DNS/load-balancer stickiness can). | Retry the connect flow; confirm `PUBLIC_API_URL` matches the hostname used in the browser. |
| `?status=error&reason=connect_failed` | Provider rejected the code exchange or token/identity fetch (wrong secret, redirect mismatch, scope mismatch, provider outage). | Check backend logs around the callback; verify console settings in §4; recreate backend after credential changes. |
| `redirect_uri_mismatch` / invalid redirect at provider | Console redirect URI differs from `${PUBLIC_API_URL}/api/v1/connections/<provider>/callback`. | Register the exact HTTPS URI; no trailing slash. |
| Provider card shows "Not configured" | Client ID or secret empty. | Fill both in `.env`; recreate backend. |
| `429 too_many_attempts` on login | Account lockout after 5 failures (15 minutes). | Wait, or ask the operator to reset `failed_login_count`/`locked_until` in PostgreSQL. |
| Activity page shows "temporarily unavailable" | MongoDB unreachable; API returned `503 audit_unavailable`. | `docker compose ps mongo`, check credentials in `MONGO_URL`; health `/health/ready` shows the check. |
| Uploads fail with `storage_error` / `500` | Disk full or volume permission problem. | Check `df -h`, `docker volume inspect`, logs. |
| Upload refused with 413 | File exceeds `MAX_UPLOAD_MB` (default 100) or user quota (`DEFAULT_STORAGE_QUOTA_MB`); the frontend also enforces 100 MiB client-side. | Raise limits deliberately and rebuild/restart; quota errors are per-user. |
| Download errors "encrypted file data is unavailable" | Blob missing from storage volume (e.g. volume lost/restored without matching DB). | Restore the storage volume from the matching backup. |
| "failed its integrity check" in browser | Envelope/ciphertext corrupted or vault key mismatch (file from another vault). | Check storage integrity; files cannot be recovered if the ciphertext was altered. |
| `docker compose up` complains `POSTGRES_PASSWORD: set ... in .env` | Empty required variables. | Run `python3 scripts/generate_secrets.py --write .env` and check `.env`. |

---

## 12. Key and secret rotation (quick reference)

Full details are in [`../SECURITY.md`](../SECURITY.md#8-key-and-secret-rotation). Operational summary:

- **`TOKEN_ENCRYPTION_KEY`:** set `TOKEN_ENCRYPTION_KEY=<new>,<old>`, recreate backend. Existing provider connections keep working (decrypt falls back to `<old>`, and are re-encrypted with `<new>` when next used/refreshed). After all connections have been touched or reconnected, remove `<old>`. Never remove a key that is still needed to decrypt existing rows or connected accounts will show as needing reconnect.
- **`SECRET_KEY`:** replace and recreate backend. Every session is invalidated (users sign in again). Vault data is unaffected.
- **Database passwords:** change in PostgreSQL/Mongo and in `.env` in the same window; recreate `postgres`/`mongo` with updated volumes or run `ALTER USER` / `changePassword` first, then recreate `backend`. Test `health/ready`.
- **Per-user vault passphrase:** Settings → Vault passphrase (requires account password and unlocked vault). Re-wraps the same VMK; files are not re-encrypted; vault locks afterwards.
- **Provider client secrets:** rotate in the provider console, update `.env`, recreate backend.

---

## 13. Local verification

Run the frontend checks from `frontend/`:

```bash
npm run lint
npm run typecheck
npm test
NEXT_PUBLIC_API_URL=http://localhost:8000 npm run build
```

`npm run build` inlines `NEXT_PUBLIC_API_URL` into the bundle and the CSP; set the production API URL before building for Vercel.

Checks completed on the initial commit:

- **Frontend:** ESLint clean, `tsc --noEmit` clean, 45 Vitest tests passed, production build succeeded (13 routes).
- **Production server (`next start`, `NEXT_PUBLIC_API_URL=http://localhost:8000`):** `/`, `/login`, `/register`, `/setup-vault`, `/dashboard`, `/files`, `/connections`, `/connections/example-id`, `/activity` and `/settings` returned 200 with a fresh per-request CSP nonce on every script tag. Nonces differed across requests; HSTS, `X-Frame-Options: DENY`, `nosniff`, referrer and permissions policies were present; there was no `X-Powered-By` and no inline `style` attributes or inline event handlers.
- **Browser flow (headless Chrome, production build + local API):** sign-in, vault unlock, upload of seven sample files, download and decryption, rename, activity feed and navigation through all workspace pages completed without CSP violations. The screenshots in `docs/screenshots/` were captured from this run.
- **Backend:** `pytest` (99 passed), `ruff check` clean, and an Alembic upgrade/downgrade/upgrade cycle against SQLite.
- **Windows local runner (`run.bat`):** Next.js dev server + FastAPI on SQLite with `AUDIT_BACKEND=memory`; `/health/ready` reported `database`, `audit_store` and `storage` as `ok`; register, vault initialize, upload/list/download/rename/delete, activity, refresh with CSRF and logout succeeded.

Not run during initial verification: Docker Compose build/up, PostgreSQL 17 and MongoDB 7 containers, real provider OAuth round-trips, and automated browser E2E in CI. Use the checklist in [section 10](#10-post-provisioning-checklist) when provisioning the production stack.
