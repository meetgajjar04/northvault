#!/usr/bin/env python3
"""Generate strong secrets for Northvault and optionally write them to .env.

Usage:
    python scripts/generate_secrets.py                 # print values
    python scripts/generate_secrets.py --write .env    # fill empty keys in .env
                                                        # (creates it from .env.example)

Only empty keys are filled; existing secrets are never overwritten.
Uses the standard library only.
"""

from __future__ import annotations

import argparse
import base64
import os
import secrets
import shutil
import string
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _url_safe(nbytes: int) -> str:
    # No "=" padding: safe in URLs, DSNs and dotenv files.
    return base64.urlsafe_b64encode(secrets.token_bytes(nbytes)).rstrip(b"=").decode("ascii")


def _password(length: int = 32) -> str:
    # Avoid characters that need percent-encoding inside connection URLs and
    # characters some parsers treat specially in .env files.
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def generate() -> dict[str, str]:
    # Fernet keys are 32 random bytes encoded with URL-safe base64 (44 chars).
    fernet_key = base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii")
    return {
        "SECRET_KEY": "nv_" + _url_safe(36),
        "TOKEN_ENCRYPTION_KEY": fernet_key,
        "POSTGRES_PASSWORD": _password(),
        "MONGO_ROOT_PASSWORD": _password(),
    }


def fill_env(env_path: Path) -> dict[str, str]:
    """Create .env from .env.example if needed, then fill empty secret keys."""
    if not env_path.exists():
        example = ROOT / ".env.example"
        if not example.exists():
            raise SystemExit(f"Cannot create {env_path}: {example} is missing")
        shutil.copyfile(example, env_path)
        print(f"Created {env_path} from .env.example", file=sys.stderr)

    values = generate()
    lines = env_path.read_text(encoding="utf-8").splitlines()
    filled: dict[str, str] = {}
    seen: set[str] = set()
    output: list[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            output.append(line)
            continue
        key, _, current = stripped.partition("=")
        key = key.strip()
        current = current.strip()
        if key in values and not current:
            output.append(f"{key}={values[key]}")
            filled[key] = values[key]
            seen.add(key)
        else:
            output.append(line)
    # Append any keys that were absent from the template.
    for key, value in values.items():
        if key not in seen and not any(
            line.partition("=")[0].strip() == key for line in lines if "=" in line and not line.lstrip().startswith("#")
        ):
            output.append(f"{key}={value}")
            filled[key] = value

    env_path.write_text("\n".join(output) + "\n", encoding="utf-8")
    try:
        os.chmod(env_path, 0o600)
    except OSError:
        pass  # Windows best-effort
    return filled


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", metavar="ENV_FILE", help="fill empty secret values in this .env file")
    parser.add_argument("--show", action="store_true", help="print generated values (default when not writing)")
    args = parser.parse_args()

    if args.write:
        target = Path(args.write)
        if not target.is_absolute():
            target = (Path.cwd() / target).resolve()
        filled = fill_env(target)
        if filled:
            print(f"Filled {len(filled)} secret value(s) in {target}: {', '.join(sorted(filled))}", file=sys.stderr)
        else:
            print(f"No empty secret values found in {target}; nothing changed.", file=sys.stderr)
        print("Keep this file private. It is ignored by git.", file=sys.stderr)
        return 0

    values = generate()
    for key, value in values.items():
        print(f"{key}={value}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
