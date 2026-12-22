#!/bin/sh
# Apply pending PostgreSQL migrations, then run the container command.
# Migrations are versioned and idempotent, so this is safe on every start.
set -eu

if [ "${NORTHVAULT_SKIP_MIGRATIONS:-0}" != "1" ]; then
    echo "[entrypoint] applying database migrations"
    alembic upgrade head
fi

exec "$@"
