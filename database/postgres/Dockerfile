# syntax=docker/dockerfile:1.7
# PostgreSQL with the Northvault bootstrap init scripts.
# Application tables are owned by Alembic (backend container entrypoint).

FROM postgres:17-alpine

COPY init/ /docker-entrypoint-initdb.d/
RUN chmod 0644 /docker-entrypoint-initdb.d/*.sql
