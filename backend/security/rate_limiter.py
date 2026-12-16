"""Rate limiting for the public API.

Two implementations are provided:

- :class:`InMemoryRateLimiter` for local development and single-process
  deployments. It is a per-IP sliding window protected by a thread lock.
- :class:`RedisRateLimiter` for production, where multiple workers need to
  share counters. It falls back to the in-memory limiter if Redis is briefly
  unavailable, so a cache outage cannot take the whole API down.

The client IP is taken from ``request.client`` by default. ``X-Forwarded-For``
is only consulted when the direct peer is listed in ``TRUSTED_PROXIES``,
which prevents clients from spoofing their address.
"""

from __future__ import annotations

import ipaddress
import logging
import secrets
import threading
import time

from collections import deque
from math import ceil

from fastapi import HTTPException, Request

from backend import settings

logger = logging.getLogger("sheeps.security")

try:  # Redis is optional; in-memory mode does not need it.
    from redis.asyncio import Redis
except ImportError:  # pragma: no cover - depends on optional install
    Redis = None


TrustedNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network


# ---------------------------------------------------------------------------
# Client identification
# ---------------------------------------------------------------------------

def get_client_ip(
    request: Request,
    trusted_proxies: tuple[TrustedNetwork, ...] | None = None,
    trusted_client_ip_header: str | None = None,
) -> str:
    """Return the real client IP without trusting spoofable headers.

    Forwarded headers (``X-Forwarded-For`` and an optional verified edge header
    such as ``True-Client-IP`` / ``CF-Connecting-IP``) are ONLY consulted when
    the immediate socket peer is inside ``trusted_proxies``. Untrusted direct
    peers can never spoof their IP via headers.
    """

    effective_proxies = (
        settings.TRUSTED_PROXIES
        if trusted_proxies is None
        else trusted_proxies
    )
    effective_header = (
        settings.TRUSTED_CLIENT_IP_HEADER
        if trusted_client_ip_header is None
        else trusted_client_ip_header
    ).strip().lower()

    peer = request.client.host if request.client else "unknown"

    try:
        peer_ip = ipaddress.ip_address(peer)
    except ValueError:
        return peer

    if not effective_proxies:
        return str(peer_ip)

    if not any(peer_ip in network for network in effective_proxies):
        return str(peer_ip)

    # Optional single-IP header explicitly opted into after verifying that the
    # edge proxy overwrites client-supplied values (e.g. Render/Cloudflare).
    if effective_header:
        raw_edge_ip = (request.headers.get(effective_header) or "").strip()
        if raw_edge_ip:
            try:
                edge_ip = ipaddress.ip_address(raw_edge_ip)
            except ValueError:
                pass
            else:
                if not any(edge_ip in network for network in effective_proxies):
                    return str(edge_ip)

    forwarded = request.headers.get("x-forwarded-for", "")
    candidates = [item.strip() for item in forwarded.split(",") if item.strip()]

    # Walk from the closest proxy to the client and return the first address
    # that is not itself a trusted proxy.
    for candidate in reversed(candidates):
        try:
            candidate_ip = ipaddress.ip_address(candidate)
        except ValueError:
            continue

        if not any(candidate_ip in network for network in effective_proxies):
            return str(candidate_ip)

    return str(peer_ip)


# ---------------------------------------------------------------------------
# In-memory limiter
# ---------------------------------------------------------------------------

class InMemoryRateLimiter:
    """Bounded sliding-window limiter based on client IP.

    Intended for local development, single-process deployments, and brief
    failover when Redis is temporarily unreachable.
    """

    def __init__(
        self,
        max_requests: int,
        window_seconds: int,
        name: str = "default",
        max_keys: int | None = None,
    ) -> None:
        if max_requests < 1 or window_seconds < 1:
            raise ValueError(
                "Rate limit values must be greater than zero."
            )

        effective_max_keys = (
            settings.RATE_LIMIT_MAX_MEMORY_KEYS
            if max_keys is None
            else max_keys
        )
        if effective_max_keys < 1:
            raise ValueError("max_keys must be greater than zero.")

        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.name = name
        self.max_keys = effective_max_keys

        self.requests: dict[str, deque[float]] = {}
        self.lock = threading.Lock()
        self.last_cleanup = 0.0

    def _raise_limit(self, retry_after: int) -> None:
        raise HTTPException(
            status_code=429,
            detail="Too many requests. Please try again later.",
            headers={"Retry-After": str(retry_after)},
        )

    def _prune_expired_locked(self, cutoff: float) -> None:
        for ip, timestamps in list(self.requests.items()):
            while timestamps and timestamps[0] <= cutoff:
                timestamps.popleft()

            if not timestamps:
                del self.requests[ip]

    def __call__(self, request: Request) -> None:
        client_ip = get_client_ip(request)

        now = time.monotonic()
        cutoff = now - self.window_seconds

        with self.lock:
            # Periodically remove expired client records.
            if now - self.last_cleanup >= self.window_seconds:
                self._prune_expired_locked(cutoff)
                self.last_cleanup = now

            timestamps = self.requests.get(client_ip)
            if timestamps is None:
                if len(self.requests) >= self.max_keys:
                    self._prune_expired_locked(cutoff)
                    self.last_cleanup = now
                    while len(self.requests) >= self.max_keys:
                        oldest_ip = next(iter(self.requests))
                        del self.requests[oldest_ip]

                timestamps = deque()
                self.requests[client_ip] = timestamps

            # Remove expired requests for this client.
            while timestamps and timestamps[0] <= cutoff:
                timestamps.popleft()

            if len(timestamps) >= self.max_requests:
                retry_after = max(
                    1,
                    ceil(
                        self.window_seconds
                        - (now - timestamps[0])
                    ),
                )
                self._raise_limit(retry_after)

            timestamps.append(now)


# ---------------------------------------------------------------------------
# Redis limiter
# ---------------------------------------------------------------------------

# Atomic sliding-window script. Returns {allowed, oldest_timestamp_ms}.
_REDIS_SCRIPT = """
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local count = redis.call('ZCARD', key)

if count >= limit then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local oldest_score = tonumber(oldest[2]) or now
    return {0, oldest_score}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, count + 1}
"""

_redis_client = None

# Shared degraded-mode telemetry for Redis rate-limiter monitoring.
_DEGRADED_LOG_INTERVAL_SECONDS = 60.0
_health_lock = threading.Lock()
_degraded_limiters: set[str] = set()
_fallback_events_total = 0
_last_redis_error_type: str | None = None
_last_redis_error_at: float | None = None


def _record_redis_degraded(name: str, error_type: str) -> bool:
    """Mark a limiter degraded and return True on healthy -> degraded transition."""

    global _fallback_events_total, _last_redis_error_type, _last_redis_error_at

    with _health_lock:
        transitioned = name not in _degraded_limiters
        _degraded_limiters.add(name)
        _fallback_events_total += 1
        _last_redis_error_type = error_type
        _last_redis_error_at = time.time()
        return transitioned


def _record_redis_recovered(name: str) -> bool:
    """Clear degraded state for a limiter and return True if it just recovered."""

    with _health_lock:
        if name in _degraded_limiters:
            _degraded_limiters.discard(name)
            return True
        return False


def get_rate_limiter_status() -> dict[str, object]:
    """Return non-sensitive rate-limiter backend health for monitoring."""

    with _health_lock:
        degraded = bool(_degraded_limiters)
        return {
            "backend": "redis" if settings.REDIS_URL else "memory",
            "degraded": degraded,
            "fallback_events": _fallback_events_total,
        }


def reset_rate_limiter_status() -> None:
    """Reset degraded-mode counters (used by tests)."""

    global _fallback_events_total, _last_redis_error_type, _last_redis_error_at

    with _health_lock:
        _degraded_limiters.clear()
        _fallback_events_total = 0
        _last_redis_error_type = None
        _last_redis_error_at = None


def get_redis_client(url: str):
    """Create the shared async Redis client on first use."""

    global _redis_client

    if Redis is None:
        raise RuntimeError(
            "REDIS_URL is set but the 'redis' package is not installed. "
            "Install it with: pip install redis"
        )

    if _redis_client is None:
        # Short timeouts keep a dead Redis from stalling requests before the
        # in-memory fallback kicks in.
        _redis_client = Redis.from_url(
            url,
            decode_responses=True,
            socket_connect_timeout=1,
            socket_timeout=1,
        )

    return _redis_client


async def close_redis() -> None:
    """Close the shared Redis client during application shutdown."""

    global _redis_client

    if _redis_client is not None:
        try:
            close = getattr(_redis_client, "aclose", None) or _redis_client.close
            await close()
        except Exception:  # pragma: no cover - shutdown best effort
            logger.debug("Error while closing the Redis client.", exc_info=True)
        finally:
            _redis_client = None


class RedisRateLimiter:
    """Sliding-window limiter backed by Redis sorted sets.

    When Redis is temporarily unreachable, falls back to a process-local
    :class:`InMemoryRateLimiter` while emitting high-visibility state-transition
    logs and updating :func:`get_rate_limiter_status`. For expensive endpoints
    (``strict_fallback=True``, such as AI generation), the fallback limit is
    tightened per worker so a Redis outage cannot silently multiply AI quotas.
    """

    def __init__(
        self,
        name: str,
        max_requests: int,
        window_seconds: int,
        redis_url: str,
        *,
        strict_fallback: bool = False,
        fallback_max_requests: int | None = None,
    ) -> None:
        if max_requests < 1 or window_seconds < 1:
            raise ValueError(
                "Rate limit values must be greater than zero."
            )

        self.name = name
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.redis_url = redis_url
        self.strict_fallback = strict_fallback
        self._last_degraded_log = 0.0

        if fallback_max_requests is not None:
            effective_fallback_limit = max(1, int(fallback_max_requests))
        elif strict_fallback:
            divisor = max(2, settings.WORKERS)
            effective_fallback_limit = max(1, max_requests // divisor)
        else:
            effective_fallback_limit = max_requests

        self.fallback_max_requests = effective_fallback_limit

        # Used only if Redis is temporarily unreachable.
        self.fallback = InMemoryRateLimiter(
            max_requests=effective_fallback_limit,
            window_seconds=window_seconds,
            name=f"{name}:fallback",
        )

    async def __call__(self, request: Request) -> None:
        client_ip = get_client_ip(request)

        now_ms = int(time.time() * 1000)
        window_ms = self.window_seconds * 1000
        member = f"{now_ms}:{secrets.token_hex(8)}"
        key = f"sheeps:ratelimit:{self.name}:{client_ip}"

        try:
            # Resolve per call so the limiter keeps working after a lifespan
            # shutdown/reload closes the shared client.
            client = get_redis_client(self.redis_url)

            allowed, value = await client.eval(
                _REDIS_SCRIPT,
                1,
                key,
                now_ms,
                window_ms,
                self.max_requests,
                member,
            )
        except Exception as error:
            # Availability guard with explicit monitoring and stricter fallback
            # limits on expensive AI endpoints.
            error_type = type(error).__name__
            transitioned = _record_redis_degraded(self.name, error_type)
            now_mono = time.monotonic()

            if transitioned:
                logger.error(
                    "Redis rate limiter '%s' entered DEGRADED in-memory "
                    "fallback (%s; fallback_max_requests=%d/%ds).",
                    self.name,
                    error_type,
                    self.fallback_max_requests,
                    self.window_seconds,
                )
                self._last_degraded_log = now_mono
            elif now_mono - self._last_degraded_log >= _DEGRADED_LOG_INTERVAL_SECONDS:
                logger.warning(
                    "Redis rate limiter '%s' remains in DEGRADED fallback (%s).",
                    self.name,
                    error_type,
                )
                self._last_degraded_log = now_mono

            self.fallback(request)
            return

        if _record_redis_recovered(self.name):
            logger.info(
                "Redis rate limiter '%s' recovered; resuming shared Redis counters.",
                self.name,
            )

        if int(allowed) == 1:
            return

        retry_after = max(
            1,
            ceil((int(value) + window_ms - now_ms) / 1000),
        )
        raise HTTPException(
            status_code=429,
            detail="Too many requests. Please try again later.",
            headers={"Retry-After": str(retry_after)},
        )


def build_rate_limiter(
    name: str,
    max_requests: int,
    window_seconds: int,
    *,
    strict_fallback: bool = False,
):
    """Return the best limiter available for the current configuration."""

    if settings.REDIS_URL:
        return RedisRateLimiter(
            name=name,
            max_requests=max_requests,
            window_seconds=window_seconds,
            redis_url=settings.REDIS_URL,
            strict_fallback=strict_fallback,
        )

    return InMemoryRateLimiter(
        max_requests=max_requests,
        window_seconds=window_seconds,
        name=name,
    )
