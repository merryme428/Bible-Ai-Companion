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

from collections import defaultdict, deque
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
    trusted_proxies: tuple[TrustedNetwork, ...] = settings.TRUSTED_PROXIES,
) -> str:
    """Return the real client IP without trusting spoofable headers."""

    peer = request.client.host if request.client else "unknown"

    try:
        peer_ip = ipaddress.ip_address(peer)
    except ValueError:
        return peer

    if not trusted_proxies:
        return str(peer_ip)

    if not any(peer_ip in network for network in trusted_proxies):
        return str(peer_ip)

    forwarded = request.headers.get("x-forwarded-for", "")
    candidates = [item.strip() for item in forwarded.split(",") if item.strip()]

    # Walk from the closest proxy to the client and return the first address
    # that is not itself a trusted proxy.
    for candidate in reversed(candidates):
        try:
            candidate_ip = ipaddress.ip_address(candidate)
        except ValueError:
            continue

        if not any(candidate_ip in network for network in trusted_proxies):
            return str(candidate_ip)

    return str(peer_ip)


# ---------------------------------------------------------------------------
# In-memory limiter
# ---------------------------------------------------------------------------

class InMemoryRateLimiter:
    """Sliding-window limiter based on client IP.

    Intended for local development and single-process deployments.
    """

    def __init__(
        self,
        max_requests: int,
        window_seconds: int,
        name: str = "default",
    ) -> None:
        if max_requests < 1 or window_seconds < 1:
            raise ValueError(
                "Rate limit values must be greater than zero."
            )

        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.name = name

        self.requests: defaultdict[str, deque[float]] = defaultdict(deque)
        self.lock = threading.Lock()
        self.last_cleanup = 0.0

    def _raise_limit(self, retry_after: int) -> None:
        raise HTTPException(
            status_code=429,
            detail="Too many requests. Please try again later.",
            headers={"Retry-After": str(retry_after)},
        )

    def __call__(self, request: Request) -> None:
        client_ip = get_client_ip(request)

        now = time.monotonic()
        cutoff = now - self.window_seconds

        with self.lock:
            # Periodically remove expired client records.
            if now - self.last_cleanup >= self.window_seconds:
                for ip, timestamps in list(self.requests.items()):
                    while timestamps and timestamps[0] <= cutoff:
                        timestamps.popleft()

                    if not timestamps:
                        del self.requests[ip]

                self.last_cleanup = now

            timestamps = self.requests[client_ip]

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
    """Sliding-window limiter backed by Redis sorted sets."""

    def __init__(
        self,
        name: str,
        max_requests: int,
        window_seconds: int,
        redis_url: str,
    ) -> None:
        if max_requests < 1 or window_seconds < 1:
            raise ValueError(
                "Rate limit values must be greater than zero."
            )

        self.name = name
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.redis_url = redis_url

        # Used only if Redis is temporarily unreachable.
        self.fallback = InMemoryRateLimiter(
            max_requests=max_requests,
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
            # Availability guard: a Redis outage must not lock every client
            # out of the API. Fall back to the local limiter and keep going.
            logger.warning(
                "Redis rate limiter unavailable (%s); using in-memory fallback.",
                type(error).__name__,
            )
            self.fallback(request)
            return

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
):
    """Return the best limiter available for the current configuration."""

    if settings.REDIS_URL:
        return RedisRateLimiter(
            name=name,
            max_requests=max_requests,
            window_seconds=window_seconds,
            redis_url=settings.REDIS_URL,
        )

    return InMemoryRateLimiter(
        max_requests=max_requests,
        window_seconds=window_seconds,
        name=name,
    )
