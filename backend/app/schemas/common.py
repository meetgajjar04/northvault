"""Shared schema helpers."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from pydantic import AfterValidator


def _as_utc(value: datetime) -> datetime:
    """Normalise to an aware UTC datetime.

    Postgres ``timestamptz`` columns come back aware, while SQLite (used in
    tests) drops the offset. Treat naive database values as UTC so every API
    response serialises the same way (``...Z``).
    """
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


UtcDatetime = Annotated[datetime, AfterValidator(_as_utc)]
