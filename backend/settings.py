"""Central application configuration.

This module is the single place that reads environment variables. It loads
``backend/.env`` exactly once and exposes typed settings to the rest of the
API. Keeping this in one module prevents the database layer and the AI layer
from disagreeing about where secrets live.

Security notes:
- Real environment variables always win over ``.env`` (``override=False``),
  which is the safer behaviour for containers and production hosts.
- Wildcard CORS origins are rejected outright. Cookies are sent with every
  API request, so ``Access-Control-Allow-Origin: *`` would be dangerous.
- Production startup is validated by :func:`validate_settings`.
"""

from __future__ import annotations

import ipaddress
import os
from pathlib import Path

from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BACKEND_DIR.parent
ENV_FILE = BACKEND_DIR / ".env"

# Load a single .env for the whole application. Existing environment
# variables are never overwritten.
load_dotenv(ENV_FILE, override=False)


# ---------------------------------------------------------------------------
# Small, strict environment helpers
# ---------------------------------------------------------------------------

def _env(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _env_bool(name: str, default: bool = False) -> bool:
    raw = _env(name)

    if not raw:
        return default

    return raw.lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, minimum: int | None = None) -> int:
    raw = _env(name)

    if not raw:
        value = default
    else:
        try:
            value = int(raw)
        except ValueError as exc:
            raise ValueError(f"{name} must be an integer.") from exc

    if minimum is not None and value < minimum:
        raise ValueError(f"{name} must be greater than or equal to {minimum}.")

    return value


def _env_list(name: str, default: tuple[str, ...] = ()) -> list[str]:
    raw = _env(name)

    if not raw:
        return list(default)

    return [item.strip() for item in raw.split(",") if item.strip()]


def _env_networks(
    name: str,
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []

    for item in _env_list(name):
        try:
            networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError as exc:
            raise ValueError(
                f"{name} contains an invalid IP address or CIDR: {item!r}"
            ) from exc

    return tuple(networks)


# ---------------------------------------------------------------------------
# Runtime environment
# ---------------------------------------------------------------------------

ENVIRONMENT = _env("ENVIRONMENT", "development").lower()
IS_PRODUCTION = ENVIRONMENT in {"production", "prod"}

# Debug is never allowed to turn on in production, even if DEBUG=true is set.
DEBUG = _env_bool("DEBUG", False) and not IS_PRODUCTION
ENABLE_DOCS = _env_bool("ENABLE_DOCS", not IS_PRODUCTION)

LOG_LEVEL = _env("LOG_LEVEL", "debug" if DEBUG else "info").lower()

if LOG_LEVEL not in {"critical", "error", "warning", "info", "debug", "trace"}:
    raise ValueError(
        "LOG_LEVEL must be one of: critical, error, warning, info, debug, trace."
    )

HOST = _env("HOST", "127.0.0.1")
PORT = _env_int("PORT", 8000, minimum=1)
WORKERS = _env_int("WORKERS", 1, minimum=1)


# ---------------------------------------------------------------------------
# AI provider
# ---------------------------------------------------------------------------

GEMINI_API_KEY = _env("GEMINI_API_KEY")
GEMINI_MODEL = _env("GEMINI_MODEL", "gemini-3.5-flash-lite")

# First fallback: Groq (official async SDK).
GROQ_API_KEY = _env("GROQ_API_KEY")
GROQ_MODEL = _env("GROQ_MODEL", "openai/gpt-oss-120b")
GROQ_BASE_URL = _env("GROQ_BASE_URL", "https://api.groq.com/openai/v1")

# Second fallback: OpenRouter (OpenAI-compatible API).
OPENROUTER_API_KEY = _env("OPENROUTER_API_KEY")
OPENROUTER_MODEL = _env("OPENROUTER_MODEL", "openrouter/free")
OPENROUTER_BASE_URL = _env(
    "OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1"
)
# Optional attribution headers; they never contain secrets.
OPENROUTER_SITE_URL = _env("OPENROUTER_SITE_URL") or None
OPENROUTER_APP_NAME = _env(
    "OPENROUTER_APP_NAME", "Sheep's Bible AI Companion"
)

# Third fallback: NVIDIA NIM (OpenAI-compatible chat completions API).
NVIDIA_API_KEY = _env("NVIDIA_API_KEY")
NVIDIA_MODEL = _env(
    "NVIDIA_MODEL", "nvidia/nemotron-3.5-lightning-30b-a3b"
)
NVIDIA_BASE_URL = _env(
    "NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1"
)

AI_REQUEST_TIMEOUT_SECONDS = _env_int(
    "AI_REQUEST_TIMEOUT_SECONDS", 30, minimum=1
)
AI_MAX_OUTPUT_TOKENS = _env_int(
    "AI_MAX_OUTPUT_TOKENS", 4096, minimum=1
)
AI_MAX_CONCURRENT_REQUESTS = _env_int(
    "AI_MAX_CONCURRENT_REQUESTS", 20, minimum=1
)
ENABLE_AI_PREVIEW_ENDPOINT = _env_bool(
    "ENABLE_AI_PREVIEW_ENDPOINT", not IS_PRODUCTION
)


# ---------------------------------------------------------------------------
# Daily devotional (Christ Himself API — non-AI)
# ---------------------------------------------------------------------------

DEVOTIONAL_API_URL = _env(
    "DEVOTIONAL_API_URL", "https://christhimself.com/api/v1/today"
)
DEVOTIONAL_TIMEZONE = _env("DEVOTIONAL_TIMEZONE", "UTC")
DEVOTIONAL_REQUEST_TIMEOUT_SECONDS = _env_int(
    "DEVOTIONAL_REQUEST_TIMEOUT_SECONDS", 15, minimum=1
)


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------

DB_HOST = _env("DB_HOST", "127.0.0.1")
DB_PORT = _env_int("DB_PORT", 3306, minimum=1)
DB_USER = _env("DB_USER", "root")
DB_PASSWORD = _env("DB_PASSWORD", "")
DB_NAME = _env("DB_NAME", "sheeps_db")

DB_SSL = _env_bool("DB_SSL", False)
DB_SSL_CA = _env("DB_SSL_CA") or None

DB_POOL_SIZE = _env_int("DB_POOL_SIZE", 5, minimum=1)
DB_MAX_OVERFLOW = _env_int("DB_MAX_OVERFLOW", 10, minimum=0)
DB_POOL_TIMEOUT = _env_int("DB_POOL_TIMEOUT", 30, minimum=1)


# ---------------------------------------------------------------------------
# Guest sessions and cookies
# ---------------------------------------------------------------------------

COOKIE_NAME = _env("COOKIE_NAME", "sheeps_guest_session")
COOKIE_SECURE = _env_bool("COOKIE_SECURE", IS_PRODUCTION)
COOKIE_SAMESITE = _env("COOKIE_SAMESITE", "lax").lower()

if COOKIE_SAMESITE not in {"lax", "strict", "none"}:
    raise ValueError("COOKIE_SAMESITE must be one of: lax, strict, none.")

if COOKIE_SAMESITE == "none" and not COOKIE_SECURE:
    raise ValueError("COOKIE_SAMESITE=none requires COOKIE_SECURE=true.")

SESSION_LIFETIME_DAYS = _env_int("SESSION_LIFETIME_DAYS", 30, minimum=1)


# ---------------------------------------------------------------------------
# HTTP / proxy / TLS
# ---------------------------------------------------------------------------

_DEFAULT_DEV_ORIGINS: tuple[str, ...] = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://localhost:5500",
    "http://127.0.0.1:5500",
)

ALLOWED_ORIGINS = [
    origin.rstrip("/")
    for origin in _env_list(
        "ALLOWED_ORIGINS",
        () if IS_PRODUCTION else _DEFAULT_DEV_ORIGINS,
    )
]

if "*" in ALLOWED_ORIGINS:
    raise ValueError(
        "ALLOWED_ORIGINS may not contain '*'. List explicit origins instead, "
        "because the API uses credentialed cookies."
    )

ALLOWED_HOSTS = _env_list(
    "ALLOWED_HOSTS",
    () if IS_PRODUCTION else ("*",),
)

if not ALLOWED_HOSTS and IS_PRODUCTION:
    # Render injects RENDER_EXTERNAL_HOSTNAME with the service's exact domain.
    _render_host = _env("RENDER_EXTERNAL_HOSTNAME")
    if _render_host:
        ALLOWED_HOSTS = [_render_host]

if "*" in ALLOWED_HOSTS and IS_PRODUCTION:
    raise ValueError(
        "ALLOWED_HOSTS may not contain '*' in production. "
        "List explicit hostnames instead."
    )

# Proxy addresses whose X-Forwarded-For headers may be trusted.
TRUSTED_PROXIES = _env_networks("TRUSTED_PROXIES")

# Optional single-IP header set by a verified edge proxy (e.g. Render/Cloudflare).
# Only consulted when the direct socket peer is inside TRUSTED_PROXIES.
_ALLOWED_CLIENT_IP_HEADERS = frozenset({"", "true-client-ip", "cf-connecting-ip"})
TRUSTED_CLIENT_IP_HEADER = _env("TRUSTED_CLIENT_IP_HEADER").lower()

if TRUSTED_CLIENT_IP_HEADER not in _ALLOWED_CLIENT_IP_HEADERS:
    raise ValueError(
        "TRUSTED_CLIENT_IP_HEADER must be empty or one of: "
        "true-client-ip, cf-connecting-ip."
    )

FORWARDED_ALLOW_IPS = (
    _env("FORWARDED_ALLOW_IPS")
    or ",".join(str(network) for network in TRUSTED_PROXIES)
    or "127.0.0.1"
)

FORCE_HTTPS = _env_bool("FORCE_HTTPS", False)
HSTS_ENABLED = _env_bool("HSTS_ENABLED", False)
HSTS_MAX_AGE = _env_int("HSTS_MAX_AGE", 31536000, minimum=0)

MAX_REQUEST_BYTES = _env_int("MAX_REQUEST_BYTES", 1_048_576, minimum=1024)


# ---------------------------------------------------------------------------
# Shared (multi-process) rate limiting
# ---------------------------------------------------------------------------

REDIS_URL = _env("REDIS_URL") or None
RATE_LIMIT_MAX_MEMORY_KEYS = _env_int(
    "RATE_LIMIT_MAX_MEMORY_KEYS", 10_000, minimum=100
)


# ---------------------------------------------------------------------------
# Rate limit values (requests per minute)
# ---------------------------------------------------------------------------

RATE_LIMIT_GUEST_SESSION_PER_MIN = _env_int(
    "RATE_LIMIT_GUEST_SESSION_PER_MIN", 10, minimum=1
)
RATE_LIMIT_AI_PER_MIN = _env_int("RATE_LIMIT_AI_PER_MIN", 20, minimum=1)
RATE_LIMIT_AI_PREVIEW_PER_MIN = _env_int(
    "RATE_LIMIT_AI_PREVIEW_PER_MIN", 5, minimum=1
)
RATE_LIMIT_AI_CONVERSATION_PER_MIN = _env_int(
    "RATE_LIMIT_AI_CONVERSATION_PER_MIN", 10, minimum=1
)
RATE_LIMIT_AI_MESSAGE_PER_MIN = _env_int(
    "RATE_LIMIT_AI_MESSAGE_PER_MIN", 20, minimum=1
)
RATE_LIMIT_BIBLE_PER_MIN = _env_int("RATE_LIMIT_BIBLE_PER_MIN", 60, minimum=1)
RATE_LIMIT_DEVOTIONAL_PER_MIN = _env_int(
    "RATE_LIMIT_DEVOTIONAL_PER_MIN", 120, minimum=1
)
RATE_LIMIT_READ_PER_MIN = _env_int("RATE_LIMIT_READ_PER_MIN", 300, minimum=1)
RATE_LIMIT_WRITE_PER_MIN = _env_int("RATE_LIMIT_WRITE_PER_MIN", 120, minimum=1)
RATE_LIMIT_HEALTH_PER_MIN = _env_int("RATE_LIMIT_HEALTH_PER_MIN", 60, minimum=1)
RATE_LIMIT_SESSION_READ_PER_MIN = _env_int(
    "RATE_LIMIT_SESSION_READ_PER_MIN", 120, minimum=1
)

RATE_LIMIT_BOOKMARK_PER_MIN = _env_int("RATE_LIMIT_BOOKMARK_PER_MIN", 20, minimum=1)
RATE_LIMIT_HIGHLIGHT_PER_MIN = _env_int(
    "RATE_LIMIT_HIGHLIGHT_PER_MIN", 20, minimum=1
)
RATE_LIMIT_NOTE_PER_MIN = _env_int("RATE_LIMIT_NOTE_PER_MIN", 20, minimum=1)
RATE_LIMIT_READING_RECORD_PER_MIN = _env_int(
    "RATE_LIMIT_READING_RECORD_PER_MIN", 60, minimum=1
)
RATE_LIMIT_PREFERENCES_UPDATE_PER_MIN = _env_int(
    "RATE_LIMIT_PREFERENCES_UPDATE_PER_MIN", 30, minimum=1
)


# ---------------------------------------------------------------------------
# Startup validation
# ---------------------------------------------------------------------------

def _ai_provider_warnings() -> list[str]:
    """Warn about missing providers without ever exposing key values."""

    warnings: list[str] = []

    if not GEMINI_API_KEY:
        warnings.append(
            "GEMINI_API_KEY is not set; the Gemini primary provider is "
            "unavailable."
        )

    if not GROQ_API_KEY:
        warnings.append(
            "GROQ_API_KEY is not set; the Groq fallback is unavailable."
        )

    if not OPENROUTER_API_KEY:
        warnings.append(
            "OPENROUTER_API_KEY is not set; the OpenRouter fallback is "
            "unavailable."
        )

    if not NVIDIA_API_KEY:
        warnings.append(
            "NVIDIA_API_KEY is not set; the NVIDIA NIM fallback is "
            "unavailable."
        )

    if not any((
        GEMINI_API_KEY,
        GROQ_API_KEY,
        OPENROUTER_API_KEY,
        NVIDIA_API_KEY,
    )):
        warnings.append(
            "No AI provider API key is set; AI endpoints will return 503."
        )

    return warnings


def validate_settings() -> list[str]:
    """Validate the configuration and return non-fatal warnings.

    In production, insecure settings raise ``RuntimeError`` so the process
    refuses to start. Development keeps working with sensible defaults.
    """

    warnings: list[str] = []

    if not IS_PRODUCTION:
        warnings.extend(_ai_provider_warnings())
        return warnings

    if _env_bool("DEBUG", False):
        raise RuntimeError("DEBUG must be false in production.")

    errors: list[str] = []

    if not DB_PASSWORD:
        errors.append("DB_PASSWORD must be set in production.")

    if DB_USER.lower() == "root":
        errors.append("DB_USER must not be 'root' in production.")

    if not ALLOWED_HOSTS or "*" in ALLOWED_HOSTS:
        errors.append(
            "ALLOWED_HOSTS must list explicit hostnames in production."
        )

    if not COOKIE_SECURE:
        errors.append("COOKIE_SECURE must be true in production.")

    if ENABLE_DOCS:
        errors.append("ENABLE_DOCS must be false in production.")

    warnings.extend(_ai_provider_warnings())

    if not ALLOWED_ORIGINS:
        warnings.append(
            "ALLOWED_ORIGINS is empty; only same-origin browser requests "
            "will be allowed."
        )

    if not FORCE_HTTPS and not HSTS_ENABLED:
        warnings.append(
            "Enable FORCE_HTTPS or HSTS_ENABLED when production traffic "
            "terminates TLS in front of this app."
        )

    if FORCE_HTTPS and not TRUSTED_PROXIES:
        warnings.append(
            "FORCE_HTTPS is on but TRUSTED_PROXIES is empty. Behind a TLS "
            "proxy, enable proxy headers and trust the proxy address or the "
            "app can redirect in a loop."
        )

    if not TRUSTED_PROXIES:
        warnings.append(
            "TRUSTED_PROXIES is empty; X-Forwarded-For will be ignored and "
            "rate limits will key on the proxy IP if one is present."
        )

    if not REDIS_URL:
        warnings.append(
            "REDIS_URL is not set; rate limits are per-process and can be "
            "bypassed by running multiple workers."
        )

    if errors:
        raise RuntimeError(
            "Refusing to start with insecure production settings: "
            + " ".join(errors)
        )

    return warnings
