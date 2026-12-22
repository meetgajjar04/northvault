"""Placeholder module to keep model imports explicit.

Audit events live in MongoDB and are intentionally not represented as SQL
tables. ``app.models`` imports this module so Alembic and the application can
import every SQL model with ``import app.models``.
"""

no_sql_models = True
