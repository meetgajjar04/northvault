"""Local encrypted-blob storage.

Only ciphertext reaches this layer. Storage keys are server-generated UUIDs and
are validated before any filesystem access to prevent path traversal.
"""

from __future__ import annotations

import os
import re
import shutil
import tempfile
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from typing import BinaryIO

import anyio

_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_STORAGE_KEY_RE = re.compile(rf"^{_UUID}/{_UUID}$")
_USER_ID_RE = re.compile(rf"^{_UUID}$")
CHUNK_SIZE = 64 * 1024


class StorageError(Exception):
    pass


class StorageTooLarge(StorageError):
    pass


class StorageObjectMissing(StorageError):
    pass


class LocalStorage:
    def __init__(self, root: str) -> None:
        self.root = Path(root).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------- helpers
    @staticmethod
    def new_key(user_id: str) -> str:
        return f"{user_id}/{uuid.uuid4()}"

    def _path(self, storage_key: str) -> Path:
        if not _STORAGE_KEY_RE.fullmatch(storage_key):
            raise StorageError("Invalid storage key")
        candidate = (self.root / storage_key).resolve()
        try:
            candidate.relative_to(self.root)
        except ValueError as exc:  # pragma: no cover - defense in depth
            raise StorageError("Storage key escaped the storage root") from exc
        return candidate

    def _user_dir(self, user_id: str) -> Path:
        if not _USER_ID_RE.fullmatch(user_id):
            raise StorageError("Invalid user identifier")
        candidate = (self.root / user_id).resolve()
        try:
            candidate.relative_to(self.root)
        except ValueError as exc:  # pragma: no cover
            raise StorageError("User directory escaped the storage root") from exc
        return candidate

    @staticmethod
    def _flush_and_fsync(handle: BinaryIO) -> None:
        handle.flush()
        os.fsync(handle.fileno())

    # --------------------------------------------------------------- write
    async def save(self, stream: AsyncIterator[bytes], storage_key: str, max_bytes: int) -> int:
        """Atomically write ciphertext, enforcing a hard byte limit."""
        path = self._path(storage_key)
        await anyio.to_thread.run_sync(lambda: path.parent.mkdir(parents=True, exist_ok=True))
        temp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.part")
        total = 0
        handle: BinaryIO | None = None
        try:
            handle = await anyio.to_thread.run_sync(temp_path.open, "wb")
            async for chunk in stream:
                if not isinstance(chunk, (bytes, bytearray, memoryview)):
                    raise StorageError("Upload stream produced a non-bytes chunk")
                total += len(chunk)
                if total > max_bytes:
                    raise StorageTooLarge("Upload exceeds the configured size limit")
                await anyio.to_thread.run_sync(handle.write, chunk)
            await anyio.to_thread.run_sync(self._flush_and_fsync, handle)
            await anyio.to_thread.run_sync(handle.close)
            handle = None
            await anyio.to_thread.run_sync(os.replace, temp_path, path)
            return total
        except BaseException:
            if handle is not None:
                try:
                    await anyio.to_thread.run_sync(handle.close)
                except Exception:
                    pass
            try:
                await anyio.to_thread.run_sync(lambda: temp_path.unlink(missing_ok=True))
            except Exception:
                pass
            raise

    # ---------------------------------------------------------------- read
    async def open_chunks(self, storage_key: str) -> AsyncIterator[bytes]:
        path = self._path(storage_key)
        try:
            handle = await anyio.to_thread.run_sync(path.open, "rb")
        except FileNotFoundError as exc:
            raise StorageObjectMissing("Stored object is missing") from exc
        try:
            while True:
                chunk = await anyio.to_thread.run_sync(handle.read, CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk
        finally:
            await anyio.to_thread.run_sync(handle.close)

    async def size(self, storage_key: str) -> int:
        path = self._path(storage_key)
        try:
            return await anyio.to_thread.run_sync(lambda: path.stat().st_size)
        except FileNotFoundError as exc:
            raise StorageObjectMissing("Stored object is missing") from exc

    # -------------------------------------------------------------- delete
    async def delete(self, storage_key: str) -> None:
        path = self._path(storage_key)
        await anyio.to_thread.run_sync(lambda: path.unlink(missing_ok=True))

    async def delete_user(self, user_id: str) -> None:
        directory = self._user_dir(user_id)
        await anyio.to_thread.run_sync(lambda: shutil.rmtree(directory, ignore_errors=True))

    async def ping(self) -> bool:
        def _check() -> bool:
            self.root.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=self.root, prefix=".health-", delete=True) as handle:
                handle.write(b"ok")
                handle.flush()
            return True

        try:
            return await anyio.to_thread.run_sync(_check)
        except Exception:
            return False
