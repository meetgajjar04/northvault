"""Pure-ASGI middleware: request IDs, security headers, structured access logs.

Kept as pure ASGI (not BaseHTTPMiddleware) so streaming uploads/downloads are
never buffered or wrapped in a way that breaks cancellation.
"""

from __future__ import annotations

import json
import logging
import re
import time
import uuid

from starlette.datastructures import MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import Settings

logger = logging.getLogger("northvault.access")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{8,64}$")
_QUIET_PATHS = {"/health/live", "/health/ready"}


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp, settings: Settings) -> None:
        self.app = app
        self.settings = settings

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        incoming = ""
        for raw_name, raw_value in scope.get("headers", []):
            if raw_name == b"x-request-id":
                incoming = raw_value.decode("latin-1", "ignore")
                break
        request_id = incoming if _REQUEST_ID_RE.fullmatch(incoming) else uuid.uuid4().hex
        state = scope.setdefault("state", {})
        state["request_id"] = request_id

        started = time.perf_counter()
        response_started = False
        status_code = 500

        async def send_wrapper(message: Message) -> None:
            nonlocal response_started, status_code
            if message["type"] == "http.response.start":
                response_started = True
                status_code = int(message["status"])
                headers = MutableHeaders(scope=message)
                headers["X-Request-ID"] = request_id
                headers["X-Content-Type-Options"] = "nosniff"
                headers["X-Frame-Options"] = "DENY"
                headers["Referrer-Policy"] = "no-referrer"
                headers["Cross-Origin-Opener-Policy"] = "same-origin"
                headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
                if "cache-control" not in headers:
                    headers["Cache-Control"] = "no-store"
                if self.settings.is_production:
                    headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains; preload"
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        except Exception:
            logger.exception(
                "Unhandled error request_id=%s method=%s path=%s",
                request_id,
                scope.get("method", ""),
                scope.get("path", ""),
            )
            if not response_started:
                response = JSONResponse(
                    status_code=500,
                    content={
                        "detail": "An unexpected error occurred. Check the server logs with the request ID.",
                        "code": "internal_error",
                        "request_id": request_id,
                    },
                )
                await response(scope, receive, send_wrapper)
            else:
                raise
        finally:
            path = str(scope.get("path", ""))
            if path not in _QUIET_PATHS:
                duration_ms = round((time.perf_counter() - started) * 1000, 2)
                logger.info(
                    json.dumps(
                        {
                            "event": "http_request",
                            "request_id": request_id,
                            "method": scope.get("method"),
                            "path": path,
                            "status": status_code,
                            "duration_ms": duration_ms,
                        },
                        separators=(",", ":"),
                    )
                )
