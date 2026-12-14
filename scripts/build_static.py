"""Build the static frontend bundle for separate hosting (e.g. Render Static Site).

Copies ``frontend/`` and ``images/`` into ``dist/`` and injects the backend
URL into ``<meta name="api-base" content="...">`` inside ``dist/index.html``
without modifying the source files used for local development.

Environment variables:
    API_BASE_URL: Full backend origin, e.g. ``https://sheeps-api.onrender.com``.
    API_HOST:     Hostname fallback (used by Render ``fromService.property: host``),
                  automatically prefixed with ``https://``.
"""

from __future__ import annotations

import html
import os
import re
import shutil
import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = PROJECT_ROOT / "frontend"
IMAGES_DIR = PROJECT_ROOT / "images"
DIST_DIR = PROJECT_ROOT / "dist"

_META_PATTERN = re.compile(
    r'(<meta\s+name=["\']api-base["\']\s+content=["\'])([^"\']*)(["\']\s*/?>)',
    re.IGNORECASE,
)


def resolve_api_base() -> str:
    """Resolve and normalize the target backend origin from the environment."""

    explicit_url = os.getenv("API_BASE_URL", "").strip().rstrip("/")
    if explicit_url:
        return explicit_url

    host = os.getenv("API_HOST", "").strip().rstrip("/")
    if not host:
        raise ValueError(
            "Set API_BASE_URL or API_HOST before building the static site."
        )

    if host.startswith(("http://", "https://")):
        return host

    return f"https://{host}"


def build_static(api_base: str) -> Path:
    """Copy frontend assets to ``dist/`` and inject ``api_base``."""

    if not FRONTEND_DIR.is_dir():
        raise FileNotFoundError(f"Frontend directory not found: {FRONTEND_DIR}")

    if DIST_DIR.exists():
        shutil.rmtree(DIST_DIR)

    shutil.copytree(FRONTEND_DIR, DIST_DIR)

    if IMAGES_DIR.is_dir():
        shutil.copytree(IMAGES_DIR, DIST_DIR / "images", dirs_exist_ok=True)

    index_path = DIST_DIR / "index.html"
    index_html = index_path.read_text(encoding="utf-8")

    safe_base = html.escape(api_base, quote=True)
    updated_html, count = _META_PATTERN.subn(
        rf"\g<1>{safe_base}\g<3>",
        index_html,
        count=1,
    )
    if count != 1:
        raise RuntimeError(
            'Could not find <meta name="api-base" content="..."> in index.html.'
        )

    index_path.write_text(updated_html, encoding="utf-8")
    return DIST_DIR


def main() -> int:
    try:
        api_base = resolve_api_base()
        out_dir = build_static(api_base)
    except Exception as exc:
        print(f"Static build failed: {exc}", file=sys.stderr)
        return 1

    print(f"Built static site in {out_dir} (api-base={api_base})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
