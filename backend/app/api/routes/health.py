"""Liveness and readiness probes for Docker / load balancers."""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

router = APIRouter(tags=["health"])
API_VERSION = "1.0.0"


@router.get("/health/live")
async def live(request: Request) -> dict[str, str]:
    return {"status": "ok", "service": request.app.state.settings.app_name, "version": API_VERSION}


async def _check(name: str, awaitable: Any) -> tuple[str, str]:
    try:
        result = await asyncio.wait_for(awaitable, timeout=4.0)
        healthy = bool(result) if result is not None else True
        return name, "ok" if healthy else "error"
    except Exception:
        return name, "error"


@router.get("/health/ready")
async def ready(request: Request) -> JSONResponse:
    state = request.app.state
    results = await asyncio.gather(
        _check("database", state.database.ping()),
        _check("audit_store", state.audit.ping()),
        _check("storage", state.storage.ping()),
    )
    checks = {name: status for name, status in results}
    healthy = all(status == "ok" for status in checks.values())
    return JSONResponse(
        status_code=200 if healthy else 503,
        content={"status": "ready" if healthy else "degraded", "checks": checks, "version": API_VERSION},
        headers={"Cache-Control": "no-store"},
    )
