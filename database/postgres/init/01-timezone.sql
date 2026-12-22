-- Runs once, on first database initialization, as the POSTGRES_USER superuser.
-- Application tables and indexes are created by Alembic (backend entrypoint).
-- Make the database default to UTC so timestamp behaviour is predictable.

DO $$
BEGIN
    EXECUTE format('ALTER DATABASE %I SET timezone TO ''UTC''', current_database());
END
$$;
