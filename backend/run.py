"""Production-friendly entry point.

Run from the project root:

    python -m backend.run

Unlike a bare ``uvicorn backend.main:app`` command, this reads the shared
settings, hides the uvicorn server header, and only trusts forwarded headers
from the configured proxies.
"""

from __future__ import annotations

import sys

from pathlib import Path

import uvicorn

# Allow `python backend/run.py` in addition to `python -m backend.run`.
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend import settings  # noqa: E402


def main() -> None:
    reload_enabled = settings.DEBUG and settings.WORKERS == 1

    uvicorn.run(
        "backend.main:app",
        host=settings.HOST,
        port=settings.PORT,
        workers=None if reload_enabled else settings.WORKERS,
        reload=reload_enabled,
        proxy_headers=True,
        forwarded_allow_ips=settings.FORWARDED_ALLOW_IPS,
        server_header=False,
        log_level=settings.LOG_LEVEL,
    )


if __name__ == "__main__":
    main()
