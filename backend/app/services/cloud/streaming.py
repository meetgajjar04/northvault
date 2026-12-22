"""Safe streaming passthrough for provider downloads."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator

import httpx

from app.core.errors import ProviderError
from app.services.cloud.base import ProviderDownloadSpec

logger = logging.getLogger(__name__)
STREAM_CHUNK_SIZE = 64 * 1024


class ProviderStream:
    """Owns the upstream HTTP response, byte iterator and client until closed."""

    def __init__(
        self,
        *,
        client: httpx.AsyncClient,
        response: httpx.Response,
        iterator: AsyncIterator[bytes],
        first_chunk: bytes,
        spec: ProviderDownloadSpec,
    ) -> None:
        self._client = client
        self._response = response
        self._iterator = iterator
        self._first_chunk = first_chunk
        self._spec = spec
        self._closed = False

    @property
    def spec(self) -> ProviderDownloadSpec:
        return self._spec

    async def chunks(self) -> AsyncIterator[bytes]:
        try:
            if self._first_chunk:
                yield self._first_chunk
            async for chunk in self._iterator:
                yield chunk
        finally:
            await self.aclose()

    async def aclose(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await self._response.aclose()
        finally:
            await self._client.aclose()


async def open_provider_stream(spec: ProviderDownloadSpec, access_token: str, *, provider_name: str) -> ProviderStream:
    """Open the upstream download and prefetch one chunk.

    Prefetching ensures HTTP errors (expired token, rate limit, missing file)
    are raised before we commit a 200 StreamingResponse to our own client, so
    the token manager can retry once and the API can return a proper error.
    """
    client = httpx.AsyncClient(
        timeout=httpx.Timeout(connect=10.0, read=120.0, write=30.0, pool=10.0),
        follow_redirects=True,
    )
    headers = {"Accept-Encoding": "identity", "User-Agent": "Northvault/1.0"}
    headers.update(spec.headers)
    if spec.authorized:
        headers["Authorization"] = f"Bearer {access_token}"

    request = client.build_request(spec.method, spec.url, headers=headers, params=spec.params)
    try:
        response = await client.send(request, stream=True)
    except httpx.HTTPError as exc:
        await client.aclose()
        logger.warning("%s download transport error: %s", provider_name, type(exc).__name__)
        raise ProviderError(f"{provider_name} could not be reached. Try again.") from exc

    if response.status_code >= 400:
        status = response.status_code
        await response.aclose()
        await client.aclose()
        logger.warning("%s download returned HTTP %s", provider_name, status)
        if status == 401:
            raise ProviderError(
                f"{provider_name} authorization is no longer valid. Reconnect the account.",
                unauthorized=True,
            )
        if status == 404:
            raise ProviderError("The file no longer exists in the connected cloud account.", status_code=404)
        if status == 429:
            raise ProviderError(f"{provider_name} is rate limiting downloads. Try again shortly.", status_code=503)
        raise ProviderError(f"{provider_name} could not download this file (HTTP {status}).")

    iterator = response.aiter_bytes(STREAM_CHUNK_SIZE)
    try:
        first_chunk = await anext(iterator)
    except StopAsyncIteration:
        first_chunk = b""
    except httpx.HTTPError as exc:
        await response.aclose()
        await client.aclose()
        logger.warning("%s download stream error: %s", provider_name, type(exc).__name__)
        raise ProviderError(f"{provider_name} interrupted the download. Try again.") from exc
    return ProviderStream(
        client=client,
        response=response,
        iterator=iterator,
        first_chunk=first_chunk,
        spec=spec,
    )
