"""Provider registry: maps stable provider ids to configured adapters."""

from __future__ import annotations

from app.core.config import Settings
from app.core.errors import AppError
from app.services.cloud.base import CloudProvider
from app.services.cloud.dropbox import DropboxProvider
from app.services.cloud.google_drive import GoogleDriveProvider
from app.services.cloud.onedrive import OneDriveProvider


class ProviderRegistry:
    def __init__(self, settings: Settings, adapters: dict[str, CloudProvider] | None = None) -> None:
        if adapters is not None:
            self._adapters: dict[str, CloudProvider] = dict(adapters)
        else:
            self._adapters = {
                "google_drive": GoogleDriveProvider(
                    client_id=settings.google_client_id,
                    client_secret=settings.google_client_secret,
                    redirect_uri=settings.provider_redirect_uri("google_drive"),
                ),
                "dropbox": DropboxProvider(
                    client_id=settings.dropbox_client_id,
                    client_secret=settings.dropbox_client_secret,
                    redirect_uri=settings.provider_redirect_uri("dropbox"),
                ),
                "onedrive": OneDriveProvider(
                    tenant=settings.microsoft_tenant,
                    client_id=settings.microsoft_client_id,
                    client_secret=settings.microsoft_client_secret,
                    redirect_uri=settings.provider_redirect_uri("onedrive"),
                ),
            }

    def get(self, provider_id: str) -> CloudProvider:
        adapter = self._adapters.get(provider_id)
        if adapter is None:
            raise AppError(404, "provider_not_found", "Unknown cloud provider.")
        return adapter

    def find(self, provider_id: str) -> CloudProvider | None:
        return self._adapters.get(provider_id)

    def all(self) -> list[CloudProvider]:
        return list(self._adapters.values())
