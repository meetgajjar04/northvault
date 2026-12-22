# Contributing to Northvault

Thanks for taking the time to improve Northvault. Bug fixes, documentation corrections, tests and
focused feature work are all welcome.

## Before you start

- For security vulnerabilities, **do not open a public issue**. Follow the reporting steps in
  [`SECURITY.md`](SECURITY.md).
- For larger changes, open an issue first so the approach can be agreed before writing code.
- By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).

## Development setup

The fastest path on Windows is `run.bat` (see the [README](README.md#quick-start)). For manual
setup, use PostgreSQL + MongoDB as described in the README, or run the backend with SQLite and the
memory audit store:

```bash
cd backend
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt

export ENVIRONMENT=development
export DATABASE_URL="sqlite+aiosqlite:///./var/local/dev.db"
export AUDIT_BACKEND=memory
export SECRET_KEY="$(python -c 'import secrets; print(secrets.token_urlsafe(48))')"
export TOKEN_ENCRYPTION_KEY="$(python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())')"
export PUBLIC_API_URL=http://localhost:8000
export FRONTEND_URL=http://localhost:3000
export CORS_ORIGINS=http://localhost:3000
export COOKIE_SECURE=false

alembic upgrade head
uvicorn app.main:app --reload --port 8000
```

In a second terminal:

```bash
cd frontend
cp .env.example .env.local
npm install
npm run dev
```

Never commit real `.env` files, local databases, generated keys or captured tokens. Only
`.env.example` files belong in the repository.

## Checks before opening a pull request

Run the checks that match the code you touched.

**Backend** (from `backend/`):

```bash
ruff check app tests alembic
pytest
```

If you changed models or migrations, also verify an upgrade/downgrade cycle on a throwaway
database:

```bash
DATABASE_URL="sqlite+aiosqlite:///./migration-check.db" alembic upgrade head
DATABASE_URL="sqlite+aiosqlite:///./migration-check.db" alembic downgrade base
DATABASE_URL="sqlite+aiosqlite:///./migration-check.db" alembic upgrade head
```

**Frontend** (from `frontend/`):

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs the same checks on every push and pull request.

## Code guidelines

- **Keep the zero-knowledge boundary intact.** Plaintext, file names, MIME types, the vault
  passphrase, derived keys and per-file keys must never be sent to the API or written to storage,
  logs, URLs or analytics.
- **Cryptography changes need tests and documentation.** Update the relevant sections of
  `SECURITY.md` and `docs/ARCHITECTURE.md` when changing envelope formats, KDF parameters, AAD
  constants, token handling or OAuth scopes.
- **Frontend styling** uses CSS Modules and custom properties in `app/globals.css`. Do not add
  Tailwind, CSS-in-JS or inline `style` attributes; the production CSP intentionally blocks inline
  styles.
- **Backend validation** happens in Pydantic schemas and route/service code. Return errors through
  `AppError` so the response keeps the `{detail, code, request_id}` shape.
- **Keep dependencies pinned** in `requirements*.txt` and `package.json`/`package-lock.json`.
- **Do not add third-party scripts, remote fonts or tracking.** The frontend is self-contained.

## Commits and pull requests

- Keep commits focused and describe the change in the imperative mood, for example
  `Fix refresh rotation when two tabs race` or `Add Dropbox folder pagination tests`.
- Separate refactors from behavior changes where practical.
- In a pull request, explain what changed and why, list the checks you ran, and include before/after
  screenshots for visible UI changes.
- Call out any security, migration or deployment implications explicitly.
