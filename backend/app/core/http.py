"""Small HTTP helpers shared by routers."""

from __future__ import annotations

import re
import unicodedata
from urllib.parse import quote


def content_disposition(filename: str) -> str:
    """Build a header-injection-safe RFC 6266 / RFC 5987 attachment header."""
    cleaned = "".join(ch for ch in filename if ch >= " " and ch not in {'"', "\\", "/"}).strip()
    cleaned = cleaned.replace("\r", " ").replace("\n", " ")[:180] or "download"
    ascii_name = unicodedata.normalize("NFKD", cleaned).encode("ascii", "ignore").decode("ascii")
    fallback = re.sub(r"[^A-Za-z0-9._ ()\-\[\]]+", "_", ascii_name).strip(" .") or "download"
    encoded = quote(cleaned, safe="")
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
