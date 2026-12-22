"""FastAPI application factory."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.trustedhost import TrustedHostMiddleware

from app.api.routes import activity, auth, connections, files, health, vault
from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.core.logging import configure_logging
from app.core.security import TokenCipher
from app.db.session import Database
from app.middleware.request_context import RequestContextMiddleware
from app.services.audit import AuditService, MemoryAuditService, MongoAuditService
from app.services.cloud.registry import ProviderRegistry
from app.services.cloud.service import CloudService
from app.services.storage import LocalStorage

logger = logging.getLogger(__name__)
API_VERSION = "1.0.0"


def create_app(
    settings: Settings | None = None,
    *,
    audit: AuditService | None = None,
    providers: ProviderRegistry | None = None,
) -> FastAPI:
    app_settings = settings or get_settings()
    configure_logging(app_settings)
    is_production = app_settings.is_production

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        database = Database(app_settings.database_url, echo=app_settings.debug and not is_production)
        storage = LocalStorage(app_settings.storage_dir)
        if audit is not None:
            audit_service: AuditService = audit
        elif app_settings.audit_backend == "memory":
            audit_service = MemoryAuditService(app_settings)
        else:
            audit_service = MongoAuditService(app_settings)
        await audit_service.startup()
        try:
            if app_settings.auto_create_tables:
                await database.create_all()
            cipher = TokenCipher(app_settings.fernet_keys)
            registry = providers or ProviderRegistry(app_settings)
            application.state.database = database
            application.state.storage = storage
            application.state.audit = audit_service
            application.state.cloud_service = CloudService(
                cipher=cipher, registry=registry, settings=app_settings
            )
            application.state.token_cipher = cipher
            logger.info(
                "Northvault API %s started (env=%s)", API_VERSION, app_settings.environment
            )
            yield
        finally:
            await audit_service.close()
            await database.dispose()

    application = FastAPI(
        title="Northvault API",
        description=(
            "Zero-knowledge encrypted file vault with read-only OAuth connections to "
            "Google Drive, Dropbox and OneDrive."
        ),
        version=API_VERSION,
        docs_url=None if is_production else "/docs",
        redoc_url=None,
        openapi_url=None if is_production else "/openapi.json",
        lifespan=lifespan,
    )
    application.state.settings = app_settings
    application.state.audit = audit

    # ---------------------------------------------------------- middleware
    application.add_middleware(RequestContextMiddleware, settings=app_settings)
    application.add_middleware(
        CORSMiddleware,
        allow_origins=app_settings.cors_origin_list,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Authorization",
            "Content-Type",
            "X-CSRF-Token",
            "X-Vault-Envelope",
            "X-Request-ID",
        ],
        expose_headers=[
            "X-Request-ID",
            "Content-Disposition",
            "X-Vault-Envelope",
            "X-Reconnect-Provider",
        ],
        max_age=600,
    )
    application.add_middleware(TrustedHostMiddleware, allowed_hosts=app_settings.trusted_host_list)

    # ------------------------------------------------------ error handlers
    @application.exception_handler(AppError)
    async def app_error_handler(request: Request, exc: AppError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"detail": exc.message, "code": exc.code, "request_id": getattr(request.state, "request_id", None)},
            headers=exc.headers,
        )

    @application.exception_handler(RequestValidationError)
    async def validation_error_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [
            {
                "loc": ".".join(str(part) for part in error.get("loc", ())),
                "msg": str(error.get("msg", "Invalid value")),
                "type": str(error.get("type", "value_error")),
            }
            for error in exc.errors()[:20]
        ]
        return JSONResponse(
            status_code=422,
            content={
                "detail": "Request validation failed.",
                "code": "validation_error",
                "errors": errors,
                "request_id": getattr(request.state, "request_id", None),
            },
        )

    @application.exception_handler(StarletteHTTPException)
    async def http_error_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, str) else "Request failed."
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "detail": detail,
                "code": f"http_{exc.status_code}",
                "request_id": getattr(request.state, "request_id", None),
            },
            headers=getattr(exc, "headers", None),
        )

    # ------------------------------------------------------------- routers
    prefix = app_settings.api_v1_prefix
    application.include_router(health.router)
    application.include_router(auth.router, prefix=prefix)
    application.include_router(vault.router, prefix=prefix)
    application.include_router(files.router, prefix=prefix)
    application.include_router(connections.router, prefix=prefix)
    application.include_router(activity.router, prefix=prefix)

    @application.get("/", include_in_schema=False)
    async def root() -> dict[str, str]:
        return {"service": "Northvault API", "version": API_VERSION, "status": "ok"}

    return application


app = create_app()
