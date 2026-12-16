"""Security smoke tests that do not require a live database.

Run from the project root:

    python -m backend.tests.security_smoke

The script exits non-zero on the first failed check.
"""

from __future__ import annotations

import ipaddress

from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from backend import settings
from backend.guest_sessions.guest_service import get_current_guest
from backend.main import app
from backend.security.rate_limit_config import ai_preview_limit
from backend.security.rate_limiter import InMemoryRateLimiter, get_client_ip


def _request(
    ip: str,
    headers: dict[str, str] | None = None,
) -> Request:
    raw_headers = [
        (name.lower().encode("latin-1"), value.encode("latin-1"))
        for name, value in (headers or {}).items()
    ]

    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/",
        "raw_path": b"/",
        "query_string": b"",
        "headers": raw_headers,
        "client": (ip, 12345),
        "server": ("testserver", 80),
    }

    return Request(scope)


def test_security_headers() -> None:
    with TestClient(app) as client:
        response = client.get("/")
        assert response.status_code == 200

        assert response.headers["x-content-type-options"] == "nosniff"
        assert response.headers["x-frame-options"] == "DENY"
        assert response.headers["referrer-policy"] == "no-referrer"
        assert "content-security-policy" in response.headers

        api_response = client.get("/api/health")
        assert api_response.status_code == 200
        assert api_response.headers["cache-control"] == "no-store"


def test_validation_errors_are_sanitized() -> None:
    app.dependency_overrides[get_current_guest] = lambda: 1
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/ai/ask",
                json={
                    "question": "SENSITIVE-MARKER-123",
                    "book": "JHN",
                    "chapter": 999,
                },
            )

            assert response.status_code == 422

            body = response.json()
            serialized = str(body)

            assert "input" not in serialized
            assert "ctx" not in serialized
            assert "999" not in serialized
            assert "SENSITIVE-MARKER-123" not in serialized
    finally:
        app.dependency_overrides.pop(get_current_guest, None)


def test_protected_endpoint_requires_session() -> None:
    with TestClient(app) as client:
        response = client.get("/api/bookmarks/")
        assert response.status_code == 401
        assert response.json()["detail"] == "Guest session required."


def test_request_size_limit() -> None:
    oversized = b"x" * (settings.MAX_REQUEST_BYTES + 1024)

    with TestClient(app) as client:
        response = client.post(
            "/api/bookmarks/",
            content=oversized,
            headers={"content-type": "application/json"},
        )

        assert response.status_code == 413
        assert response.headers["x-content-type-options"] == "nosniff"


def test_rate_limiter_rejects_after_limit() -> None:
    limiter = InMemoryRateLimiter(
        max_requests=2,
        window_seconds=60,
        name="unit-test",
    )
    request = _request("203.0.113.10")

    limiter(request)
    limiter(request)

    try:
        limiter(request)
    except HTTPException as error:
        assert error.status_code == 429
        assert error.headers["Retry-After"]
    else:
        raise AssertionError("Rate limiter did not reject the third request.")


def test_endpoint_rate_limit_returns_429_headers() -> None:
    limiter = InMemoryRateLimiter(
        max_requests=2,
        window_seconds=60,
        name="endpoint-test",
    )

    # Override the shared limiter and guest auth so this test runs offline
    # without touching the database or other checks.
    app.dependency_overrides[ai_preview_limit] = limiter
    app.dependency_overrides[get_current_guest] = lambda: 1

    try:
        with TestClient(app) as client:
            invalid_body = {"question": "test", "book": "JHN"}

            for _ in range(2):
                response = client.post("/api/ai/ask", json=invalid_body)
                assert response.status_code == 422

            response = client.post("/api/ai/ask", json=invalid_body)
            assert response.status_code == 429
            assert response.headers["retry-after"]
            assert response.headers["x-content-type-options"] == "nosniff"
    finally:
        app.dependency_overrides.pop(ai_preview_limit, None)
        app.dependency_overrides.pop(get_current_guest, None)


def test_forwarded_for_only_trusted_from_proxies() -> None:
    trusted = (ipaddress.ip_network("127.0.0.1/32"),)

    through_proxy = _request(
        "127.0.0.1",
        {"x-forwarded-for": "198.51.100.5"},
    )
    assert get_client_ip(through_proxy, trusted) == "198.51.100.5"

    direct = _request(
        "203.0.113.10",
        {"x-forwarded-for": "198.51.100.5"},
    )
    assert get_client_ip(direct, trusted) == "203.0.113.10"


def test_cors_preflight_when_configured() -> None:
    if not settings.ALLOWED_ORIGINS:
        return

    origin = settings.ALLOWED_ORIGINS[0]

    with TestClient(app) as client:
        response = client.options(
            "/api/bookmarks/",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "GET",
            },
        )

        assert response.status_code in {200, 204}
        assert response.headers["access-control-allow-origin"] == origin

        disallowed = client.options(
            "/api/bookmarks/",
            headers={
                "Origin": "https://evil.example",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert "access-control-allow-origin" not in disallowed.headers


def test_docs_exposure_matches_configuration() -> None:
    with TestClient(app) as client:
        response = client.get("/docs")

        if settings.ENABLE_DOCS:
            assert response.status_code == 200
        else:
            assert response.status_code == 404


def main() -> None:
    tests = [
        test_security_headers,
        test_validation_errors_are_sanitized,
        test_protected_endpoint_requires_session,
        test_request_size_limit,
        test_rate_limiter_rejects_after_limit,
        test_endpoint_rate_limit_returns_429_headers,
        test_forwarded_for_only_trusted_from_proxies,
        test_cors_preflight_when_configured,
        test_docs_exposure_matches_configuration,
    ]

    for test in tests:
        test()
        print(f"PASS {test.__name__}")

    print(f"\nAll {len(tests)} security smoke tests passed.")


if __name__ == "__main__":
    main()
