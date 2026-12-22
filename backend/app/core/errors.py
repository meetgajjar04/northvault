"""Application-level exceptions with stable machine-readable codes."""

from __future__ import annotations


class AppError(Exception):
    """An expected error that is safe to show to the client."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.headers = headers or {}


class ProviderError(Exception):
    """An upstream cloud-provider failure.

    Adapters raise this so the HTTP layer can translate it into a stable API
    error without leaking upstream response bodies (which may contain tokens).
    """

    def __init__(self, message: str, *, unauthorized: bool = False, status_code: int = 502) -> None:
        super().__init__(message)
        self.message = message
        self.unauthorized = unauthorized
        self.status_code = status_code
