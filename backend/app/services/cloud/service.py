"""OAuth connection lifecycle, encrypted token storage and token refresh."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, TypeVar
from urllib.parse import urlencode

from sqlalchemy import delete, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings
from app.core.errors import AppError, ProviderError
from app.core.security import (
    TokenCipher,
    TokenCipherError,
    as_utc,
    create_pkce_pair,
    hash_token,
    new_secret_token,
    utcnow,
)
from app.models import CloudConnection, OAuthState
from app.schemas.connections import ConnectionOut, ProviderOut
from app.services.cloud.base import CloudProvider, TokenSet
from app.services.cloud.registry import ProviderRegistry
from app.services.cloud.streaming import ProviderStream, open_provider_stream

logger = logging.getLogger(__name__)
T = TypeVar("T")

RECONNECT_MESSAGE = "This cloud connection has expired or was revoked. Disconnect it and connect the account again."


@dataclass(slots=True)
class CallbackOutcome:
    redirect_url: str
    user_id: str | None
    provider: str | None
    event: str | None
    resource_id: str | None = None


class CloudService:
    def __init__(self, *, cipher: TokenCipher, registry: ProviderRegistry, settings: Settings) -> None:
        self.cipher = cipher
        self.registry = registry
        self.settings = settings

    # ------------------------------------------------------------ providers
    def providers(self) -> list[ProviderOut]:
        return [
            ProviderOut(
                id=adapter.id,
                name=adapter.name,
                description=adapter.description,
                configured=adapter.configured,
                scopes=list(adapter.scopes),
            )
            for adapter in self.registry.all()
        ]

    @staticmethod
    def connection_out(connection: CloudConnection, registry: ProviderRegistry) -> ConnectionOut:
        adapter = registry.find(connection.provider)
        return ConnectionOut(
            id=connection.id,
            provider=connection.provider,
            provider_name=adapter.name if adapter else connection.provider,
            account_label=connection.account_label,
            account_email=connection.account_email,
            status=connection.status,
            last_synced_at=connection.last_synced_at,
            created_at=connection.created_at,
            updated_at=connection.updated_at,
        )

    async def get_connection(self, db: AsyncSession, *, user_id: str, connection_id: str) -> CloudConnection:
        result = await db.execute(
            select(CloudConnection).where(
                CloudConnection.id == connection_id, CloudConnection.user_id == user_id
            )
        )
        connection = result.scalar_one_or_none()
        if connection is None:
            raise AppError(404, "connection_not_found", "Cloud connection not found.")
        return connection

    async def list_connections(self, db: AsyncSession, *, user_id: str) -> list[ConnectionOut]:
        result = await db.execute(
            select(CloudConnection)
            .where(CloudConnection.user_id == user_id)
            .order_by(CloudConnection.created_at.desc())
        )
        return [self.connection_out(row, self.registry) for row in result.scalars().all()]

    # --------------------------------------------------------------- tokens
    def _decrypt_tokens(self, connection: CloudConnection) -> tuple[TokenSet, str | None]:
        try:
            rotated = self.cipher.rotate(connection.encrypted_tokens)
            bundle = self.cipher.decrypt(rotated or connection.encrypted_tokens)
            tokens = TokenSet.from_bundle(bundle)
        except (TokenCipherError, ValueError) as exc:
            logger.error("Stored token bundle for connection %s cannot be decrypted", connection.id)
            raise AppError(
                409,
                "connection_expired",
                RECONNECT_MESSAGE,
                headers={"X-Reconnect-Provider": connection.provider},
            ) from exc
        return tokens, rotated

    async def _mark_reauth_required(self, db: AsyncSession, connection: CloudConnection) -> None:
        connection.status = "error"
        connection.updated_at = utcnow()
        await db.commit()

    async def ensure_access_token(self, db: AsyncSession, connection: CloudConnection, *, force: bool = False) -> str:
        adapter = self.registry.get(connection.provider)
        try:
            tokens, rotated = self._decrypt_tokens(connection)
        except AppError:
            await self._mark_reauth_required(db, connection)
            raise

        if rotated:
            connection.encrypted_tokens = rotated
            connection.updated_at = utcnow()
            await db.commit()

        if not force and not tokens.needs_refresh():
            if connection.status == "error":
                connection.status = "active"
                connection.updated_at = utcnow()
                await db.commit()
            return tokens.access_token

        if not tokens.refresh_token:
            await self._mark_reauth_required(db, connection)
            raise AppError(409, "connection_expired", RECONNECT_MESSAGE)

        try:
            refreshed = await adapter.refresh_access_token(tokens.refresh_token)
        except ProviderError as exc:
            logger.warning("Token refresh failed for connection %s (%s)", connection.id, adapter.id)
            await self._mark_reauth_required(db, connection)
            raise AppError(409, "connection_expired", RECONNECT_MESSAGE) from exc

        merged = TokenSet(
            access_token=refreshed.access_token,
            refresh_token=refreshed.refresh_token or tokens.refresh_token,
            expires_at=refreshed.expires_at or tokens.expires_at,
            scopes=refreshed.scopes or tokens.scopes,
        )
        connection.encrypted_tokens = self.cipher.encrypt(merged.to_bundle())
        connection.token_expires_at = merged.expires_at
        connection.status = "active"
        connection.updated_at = utcnow()
        await db.commit()
        return merged.access_token

    @staticmethod
    def _translate_provider_error(exc: ProviderError) -> AppError:
        if exc.unauthorized:
            return AppError(409, "connection_expired", RECONNECT_MESSAGE)
        code = {
            400: "provider_request_rejected",
            404: "provider_item_not_found",
            503: "provider_unavailable",
        }.get(exc.status_code, "provider_error")
        return AppError(exc.status_code, code, exc.message)

    async def _with_token(
        self, db: AsyncSession, connection: CloudConnection, operation: Callable[[CloudProvider, str], Awaitable[T]]
    ) -> T:
        adapter = self.registry.get(connection.provider)
        token = await self.ensure_access_token(db, connection)
        try:
            return await operation(adapter, token)
        except ProviderError as exc:
            if not exc.unauthorized:
                raise self._translate_provider_error(exc) from exc

        # The provider rejected a token we believed was valid. Refresh once and retry.
        token = await self.ensure_access_token(db, connection, force=True)
        try:
            return await operation(adapter, token)
        except ProviderError as exc:
            if exc.unauthorized:
                await self._mark_reauth_required(db, connection)
            raise self._translate_provider_error(exc) from exc

    # ------------------------------------------------------------- authorize
    async def authorization_url(self, db: AsyncSession, *, user_id: str, provider_id: str) -> str:
        adapter = self.registry.get(provider_id)
        if not adapter.configured:
            raise AppError(
                503,
                "provider_not_configured",
                f"{adapter.name} is not configured on this server yet.",
            )
        state = new_secret_token(32)
        code_verifier, _ = create_pkce_pair()
        now = utcnow()
        await db.execute(delete(OAuthState).where(OAuthState.expires_at < now))
        db.add(
            OAuthState(
                state_hash=hash_token(state),
                user_id=user_id,
                provider=provider_id,
                encrypted_code_verifier=self.cipher.encrypt({"code_verifier": code_verifier}),
                redirect_uri=adapter.redirect_uri,
                expires_at=now + timedelta(minutes=10),
            )
        )
        await db.commit()
        return adapter.authorization_url(state, code_verifier)

    # -------------------------------------------------------------- callback
    def _frontend_redirect(self, *, status: str, provider: str | None, reason: str | None = None) -> str:
        params: dict[str, str] = {"status": status}
        if provider:
            params["provider"] = provider
        if reason:
            params["reason"] = reason
        return f"{self.settings.frontend_url}/connections?{urlencode(params)}"

    async def complete_callback(
        self, db: AsyncSession, *, provider_id: str, state: str | None, code: str | None, error: str | None
    ) -> CallbackOutcome:
        adapter = self.registry.find(provider_id)
        if adapter is None:
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=None, reason="provider_unknown"),
                None,
                None,
                None,
            )
        if error:
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=provider_id, reason="access_denied"),
                None,
                provider_id,
                "connection.failed",
            )
        if not state or not code or len(state) > 512 or len(code) > 4096:
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=provider_id, reason="invalid_request"),
                None,
                provider_id,
                "connection.failed",
            )

        row = await db.get(OAuthState, hash_token(state))
        if row is None or row.provider != provider_id:
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=provider_id, reason="invalid_state"),
                None,
                provider_id,
                "connection.failed",
            )
        user_id = row.user_id
        expires_at = as_utc(row.expires_at)

        # Atomically consume the state. Only one concurrent callback can win.
        result = await db.execute(
            delete(OAuthState).where(OAuthState.state_hash == row.state_hash, OAuthState.provider == provider_id)
        )
        await db.commit()
        if result.rowcount != 1 or expires_at <= utcnow():
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=provider_id, reason="invalid_state"),
                user_id,
                provider_id,
                "connection.failed",
            )

        try:
            verifier_bundle = self.cipher.decrypt(row.encrypted_code_verifier)
            code_verifier = verifier_bundle.get("code_verifier")
            if not isinstance(code_verifier, str) or not code_verifier:
                raise TokenCipherError("Missing PKCE verifier")
            tokens = await adapter.exchange_code(code, code_verifier)
            identity = await adapter.fetch_identity(tokens.access_token)
        except (TokenCipherError, ProviderError, ValueError) as exc:
            logger.warning("OAuth callback failed for provider %s: %s", provider_id, type(exc).__name__)
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=provider_id, reason="connect_failed"),
                user_id,
                provider_id,
                "connection.failed",
            )

        try:
            existing_result = await db.execute(
                select(CloudConnection).where(
                    CloudConnection.user_id == user_id,
                    CloudConnection.provider == provider_id,
                    CloudConnection.provider_account_id == identity.account_id,
                )
            )
            connection = existing_result.scalar_one_or_none()
            scopes = tokens.scopes or " ".join(adapter.scopes)
            encrypted = self.cipher.encrypt(tokens.to_bundle())
            if connection is None:
                connection = CloudConnection(
                    user_id=user_id,
                    provider=provider_id,
                    provider_account_id=identity.account_id,
                    account_label=identity.label[:255],
                    account_email=identity.email[:320] if identity.email else None,
                    encrypted_tokens=encrypted,
                    scopes=scopes,
                    token_expires_at=tokens.expires_at,
                    status="active",
                    last_synced_at=utcnow(),
                )
                db.add(connection)
            else:
                connection.account_label = identity.label[:255]
                connection.account_email = identity.email[:320] if identity.email else None
                connection.encrypted_tokens = encrypted
                connection.scopes = scopes
                connection.token_expires_at = tokens.expires_at
                connection.status = "active"
                connection.last_synced_at = utcnow()
                connection.updated_at = utcnow()
            await db.commit()
            await db.refresh(connection)
        except SQLAlchemyError:
            await db.rollback()
            logger.exception("Failed to persist cloud connection for provider %s", provider_id)
            return CallbackOutcome(
                self._frontend_redirect(status="error", provider=provider_id, reason="connect_failed"),
                user_id,
                provider_id,
                "connection.failed",
            )

        return CallbackOutcome(
            self._frontend_redirect(status="connected", provider=provider_id),
            user_id,
            provider_id,
            "connection.connected",
            connection.id,
        )

    # --------------------------------------------------------------- browse
    async def list_files(
        self, db: AsyncSession, *, user_id: str, connection_id: str, folder_id: str, page_token: str | None
    ) -> tuple[CloudProvider, Any]:
        connection = await self.get_connection(db, user_id=user_id, connection_id=connection_id)
        listing = await self._with_token(
            db, connection, lambda adapter, token: adapter.list_files(token, folder_id, page_token)
        )
        connection.last_synced_at = utcnow()
        await db.commit()
        return self.registry.get(connection.provider), listing

    async def open_download(
        self, db: AsyncSession, *, user_id: str, connection_id: str, file_id: str
    ) -> tuple[CloudProvider, ProviderStream]:
        connection = await self.get_connection(db, user_id=user_id, connection_id=connection_id)

        async def _operation(active_adapter: CloudProvider, token: str) -> tuple[CloudProvider, ProviderStream]:
            spec = await active_adapter.download_spec(token, file_id)
            stream = await open_provider_stream(spec, token, provider_name=active_adapter.name)
            return active_adapter, stream

        return await self._with_token(db, connection, _operation)

    async def disconnect(self, db: AsyncSession, *, user_id: str, connection_id: str) -> CloudConnection:
        connection = await self.get_connection(db, user_id=user_id, connection_id=connection_id)
        await db.delete(connection)
        await db.commit()
        return connection
