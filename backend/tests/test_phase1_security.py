"""Regression tests for Phase 1 (HIGH-01, HIGH-02, HIGH-04, HIGH-05) security fixes.

Run from the project root:

    python -m unittest backend.tests.test_phase1_security -v
"""

from __future__ import annotations

import asyncio
import ipaddress
import unittest
from unittest.mock import AsyncMock, patch

import httpx
import yaml
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from backend import settings
from backend.ai_assistant.messages import create_message as create_message_mod
from backend.guest_sessions.guest_service import get_current_guest
from backend.main import app
from backend.security.rate_limit_config import (
    ai_preview_limit,
    ai_question_limit,
    user_message_creation_limit,
)
from backend.security.rate_limiter import (
    InMemoryRateLimiter,
    RedisRateLimiter,
    get_client_ip,
    get_rate_limiter_status,
    reset_rate_limiter_status,
)
from backend.tests.test_ai_reliability import _FakeDBSession, _InMemoryChatStore
from database.db_connection import get_db


def _make_request(
    peer_ip: str,
    headers: dict[str, str] | None = None,
) -> Request:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "scheme": "https",
        "path": "/api/ai/conversations/1/messages",
        "raw_path": b"/api/ai/conversations/1/messages",
        "query_string": b"",
        "headers": raw_headers,
        "client": (peer_ip, 44321),
        "server": ("bible-ai-companion.onrender.com", 443),
    }
    return Request(scope)


class High05RequestSizeLimitTests(unittest.TestCase):
    """HIGH-05: Streaming request-size enforcement for chunked and malformed requests."""

    def test_oversized_chunked_request_returns_413_with_security_headers(self):
        app.dependency_overrides[get_current_guest] = lambda: 1
        try:
            with TestClient(app) as client:
                chunk = b"a" * 65536
                chunks_needed = (settings.MAX_REQUEST_BYTES // len(chunk)) + 2

                def body_stream():
                    yield b'{"question":"'
                    for _ in range(chunks_needed):
                        yield chunk
                    yield b'","book":"JHN","chapter":3}'

                response = client.post(
                    "/api/ai/ask",
                    content=body_stream(),
                    headers={"content-type": "application/json"},
                )

                self.assertEqual(response.status_code, 413)
                self.assertEqual(
                    response.json()["detail"],
                    "Request body is too large.",
                )
                self.assertEqual(
                    response.headers.get("x-content-type-options"),
                    "nosniff",
                )
        finally:
            app.dependency_overrides.pop(get_current_guest, None)

    def test_negative_and_malformed_content_length_rejected_with_400(self):
        with TestClient(app) as client:
            r_neg = client.post(
                "/api/bookmarks/",
                content=b"{}",
                headers={
                    "content-type": "application/json",
                    "content-length": "-1",
                },
            )
            self.assertEqual(r_neg.status_code, 400)
            self.assertEqual(r_neg.headers.get("x-content-type-options"), "nosniff")

            r_bad = client.post(
                "/api/bookmarks/",
                content=b"{}",
                headers={
                    "content-type": "application/json",
                    "content-length": "not-a-number",
                },
            )
            self.assertEqual(r_bad.status_code, 400)

    def test_valid_chunked_request_passes_middleware(self):
        app.dependency_overrides[get_current_guest] = lambda: 1
        try:
            with TestClient(app) as client:
                def small_stream():
                    yield b'{"question":"test",'
                    yield b'"book":"JHN","chapter":999}'

                response = client.post(
                    "/api/ai/ask",
                    content=small_stream(),
                    headers={"content-type": "application/json"},
                )
                # Reached Pydantic validation (chapter=999 -> 422), not 413/400.
                self.assertEqual(response.status_code, 422)
        finally:
            app.dependency_overrides.pop(get_current_guest, None)


class High04ShortLivedDbSessionTests(unittest.IsolatedAsyncioTestCase):
    """HIGH-04: Separate short-lived DB sessions around external AI HTTP calls."""

    def setUp(self):
        self.store = _InMemoryChatStore()
        self.sessions_opened = 0
        self.sessions_closed = 0
        self.active_sessions = 0
        self.active_during_ai_call: int | None = None

        app.dependency_overrides[get_db] = self._tracked_db
        app.dependency_overrides[get_current_guest] = lambda: 10
        app.dependency_overrides[ai_question_limit] = lambda: None
        app.dependency_overrides[user_message_creation_limit] = lambda: None

    def tearDown(self):
        app.dependency_overrides.clear()

    def _tracked_db(self):
        self.sessions_opened += 1
        self.active_sessions += 1
        try:
            yield _FakeDBSession(self.store)
        finally:
            self.active_sessions -= 1
            self.sessions_closed += 1

    async def test_no_db_session_held_open_during_external_ai_call(self):
        async def fake_ai_reply(history, scripture_contexts):
            self.active_during_ai_call = self.active_sessions
            return "God's love endures forever."

        with (
            patch(
                "backend.ai_assistant.messages.create_message.build_chat_scripture_context",
                new=AsyncMock(return_value=[]),
            ),
            patch(
                "backend.ai_assistant.messages.create_message.create_ai_chat_reply",
                new=fake_ai_reply,
            ),
        ):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                response = await client.post(
                    "/api/ai/conversations/1/messages",
                    json={"content": "Explain Psalm 136."},
                )

        self.assertEqual(response.status_code, 201)
        # Zero DB sessions were open while awaiting the AI provider!
        self.assertEqual(self.active_during_ai_call, 0)
        # Separate short-lived sessions were created and all were closed cleanly.
        self.assertEqual(self.sessions_opened, 3)
        self.assertEqual(self.sessions_closed, 3)
        self.assertEqual(self.active_sessions, 0)

    async def test_concurrent_ai_requests_do_not_starve_other_db_endpoints(self):
        ai_started = asyncio.Event()
        release_ai = asyncio.Event()
        in_flight_ai = 0

        async def slow_ai_reply(history, scripture_contexts):
            nonlocal in_flight_ai
            in_flight_ai += 1
            if in_flight_ai >= 2:
                ai_started.set()
            await release_ai.wait()
            return "Peace be with you."

        # Add a second conversation so two concurrent AI requests run in parallel.
        self.store.conversations.append(
            {
                "id": 2,
                "guest_session_id": 10,
                "title": "Second Conversation",
                "created_at": "2026-12-14T00:00:00",
                "updated_at": "2026-12-14T00:00:00",
            }
        )

        with (
            patch(
                "backend.ai_assistant.messages.create_message.build_chat_scripture_context",
                new=AsyncMock(return_value=[]),
            ),
            patch(
                "backend.ai_assistant.messages.create_message.create_ai_chat_reply",
                new=slow_ai_reply,
            ),
        ):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                t1 = asyncio.create_task(
                    client.post(
                        "/api/ai/conversations/1/messages",
                        json={"content": "First slow question"},
                    )
                )
                t2 = asyncio.create_task(
                    client.post(
                        "/api/ai/conversations/2/messages",
                        json={"content": "Second slow question"},
                    )
                )

                await asyncio.wait_for(ai_started.wait(), timeout=3.0)

                # While BOTH slow AI requests are in flight, ZERO DB sessions are held!
                self.assertEqual(self.active_sessions, 0)

                # Another DB-dependent endpoint responds immediately without blocking.
                conv_resp = await client.get("/api/ai/conversations/1")
                self.assertEqual(conv_resp.status_code, 200)
                self.assertEqual(conv_resp.json()["conversation"]["id"], 1)

                release_ai.set()
                r1, r2 = await asyncio.gather(t1, t2)

        self.assertEqual(r1.status_code, 201)
        self.assertEqual(r2.status_code, 201)
        self.assertEqual(self.active_sessions, 0)

    async def test_ai_concurrency_semaphore_rejects_saturation_cleanly(self):
        ai_started = asyncio.Event()
        release_ai = asyncio.Event()

        async def blocking_ai(history, scripture_contexts):
            ai_started.set()
            await release_ai.wait()
            return "First reply."

        self.store.conversations.append(
            {
                "id": 2,
                "guest_session_id": 10,
                "title": "Second Conversation",
                "created_at": "2026-12-14T00:00:00",
                "updated_at": "2026-12-14T00:00:00",
            }
        )

        # Force semaphore capacity = 1 and short acquire timeout for fast test.
        create_message_mod._ai_semaphores.clear()
        with (
            patch.object(settings, "AI_MAX_CONCURRENT_REQUESTS", 1),
            patch.object(create_message_mod, "_AI_SEMAPHORE_ACQUIRE_TIMEOUT_SECONDS", 0.05),
            patch(
                "backend.ai_assistant.messages.create_message.build_chat_scripture_context",
                new=AsyncMock(return_value=[]),
            ),
            patch(
                "backend.ai_assistant.messages.create_message.create_ai_chat_reply",
                new=blocking_ai,
            ),
        ):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                t1 = asyncio.create_task(
                    client.post(
                        "/api/ai/conversations/1/messages",
                        json={"content": "First request"},
                    )
                )
                await asyncio.wait_for(ai_started.wait(), timeout=2.0)

                r2 = await client.post(
                    "/api/ai/conversations/2/messages",
                    json={"content": "Second request while saturated"},
                )

                release_ai.set()
                r1 = await t1

        self.assertEqual(r1.status_code, 201)
        self.assertEqual(r2.status_code, 503)
        self.assertEqual(r2.json()["detail"]["code"], "ai_busy")
        self.assertTrue(r2.json()["detail"]["retryable"])
        self.assertEqual(r2.headers.get("retry-after"), "5")
        create_message_mod._ai_semaphores.clear()


class High02AiEndpointAuthTests(unittest.TestCase):
    """HIGH-02: No AI endpoint can be invoked without an authenticated guest session."""

    def test_all_ai_endpoints_require_guest_session(self):
        with TestClient(app) as client:
            endpoints = [
                ("POST", "/api/ai/ask", {"question": "hi", "book": "JHN", "chapter": 3}),
                ("POST", "/api/ai/conversations/", {"title": "Test"}),
                ("GET", "/api/ai/conversations/", None),
                ("GET", "/api/ai/conversations/1", None),
                ("POST", "/api/ai/conversations/1/messages", {"content": "hello"}),
                ("POST", "/api/ai/conversations/1/messages/1/retry", None),
                ("GET", "/api/ai/conversations/1/messages", None),
            ]
            for method, path, payload in endpoints:
                response = client.request(method, path, json=payload)
                self.assertEqual(
                    response.status_code,
                    401,
                    f"{method} {path} unexpectedly returned {response.status_code}",
                )

    def test_ai_preview_uses_dedicated_rate_limiter_and_token_cap(self):
        self.assertIsNot(ai_preview_limit, ai_question_limit)

        mock_preview = AsyncMock(
            return_value={
                "status": "ok",
                "question": "Explain John 3:16",
                "answer": "God loves the world.",
                "scripture": {
                    "reference": "John 3:16",
                    "translation": "KJV",
                    "verses": [{"number": 16, "text": "For God so loved the world..."}],
                    "scripture_text": "16. For God so loved the world...",
                },
            }
        )

        app.dependency_overrides[get_current_guest] = lambda: 7
        app.dependency_overrides[ai_preview_limit] = lambda: None
        try:
            with (
                patch("backend.ai_api.create_ai_preview", new=mock_preview),
                TestClient(app) as client,
            ):
                resp = client.post(
                    "/api/ai/ask",
                    json={"question": "Explain John 3:16", "book": "JHN", "chapter": 3, "verse": 16},
                )
        finally:
            app.dependency_overrides.pop(get_current_guest, None)
            app.dependency_overrides.pop(ai_preview_limit, None)

        self.assertEqual(resp.status_code, 200)
        mock_preview.assert_awaited_once()
        self.assertLessEqual(mock_preview.await_args.kwargs["max_output_tokens"], 1024)

    def test_render_blueprint_disables_ai_preview_endpoint_in_production(self):
        with open(settings.PROJECT_ROOT / "render.yaml", encoding="utf-8") as handle:
            blueprint = yaml.safe_load(handle)

        backend_svc = next(
            s for s in blueprint["services"] if s["name"] == "bible-ai-companion"
        )
        env_map = {item["key"]: item.get("value") for item in backend_svc["envVars"]}
        self.assertEqual(env_map.get("ENABLE_AI_PREVIEW_ENDPOINT"), "false")


class High01ProxyAndRedisRateLimitTests(unittest.IsolatedAsyncioTestCase):
    """HIGH-01: Proxy IP resolution, bounded memory, and monitored Redis fallback."""

    def tearDown(self):
        reset_rate_limiter_status()

    def test_untrusted_peer_cannot_spoof_any_forwarded_header(self):
        trusted = (ipaddress.ip_network("10.0.0.0/8"),)
        req = _make_request(
            "198.51.100.42",
            headers={
                "X-Forwarded-For": "203.0.113.1",
                "True-Client-IP": "203.0.113.2",
                "CF-Connecting-IP": "203.0.113.3",
            },
        )
        self.assertEqual(
            get_client_ip(req, trusted, trusted_client_ip_header="true-client-ip"),
            "198.51.100.42",
        )

    def test_trusted_proxy_rightmost_untrusted_ip_prevents_leftmost_spoofing(self):
        trusted = (
            ipaddress.ip_network("10.0.0.0/8"),
            ipaddress.ip_network("172.16.0.0/12"),
        )
        req = _make_request(
            "10.0.5.12",
            headers={
                "X-Forwarded-For": "198.51.100.99, 203.0.113.7, 172.16.0.4",
            },
        )
        self.assertEqual(
            get_client_ip(req, trusted, trusted_client_ip_header=""),
            "203.0.113.7",
        )

    def test_trusted_proxy_opt_in_edge_header_only_used_for_trusted_peer(self):
        trusted = (ipaddress.ip_network("10.0.0.0/8"),)
        req = _make_request(
            "10.0.5.12",
            headers={
                "True-Client-IP": "203.0.113.55",
                "X-Forwarded-For": "198.51.100.99, 203.0.113.55",
            },
        )
        self.assertEqual(
            get_client_ip(req, trusted, trusted_client_ip_header="true-client-ip"),
            "203.0.113.55",
        )

    def test_multiple_clients_behind_trusted_proxy_have_independent_buckets(self):
        trusted = (ipaddress.ip_network("10.0.0.0/8"),)
        limiter = InMemoryRateLimiter(max_requests=2, window_seconds=60, name="multi-client")

        req_a = _make_request("10.0.0.2", headers={"X-Forwarded-For": "203.0.113.10"})
        req_b = _make_request("10.0.0.2", headers={"X-Forwarded-For": "203.0.113.11"})

        with patch.object(settings, "TRUSTED_PROXIES", trusted):
            limiter(req_a)
            limiter(req_a)
            with self.assertRaises(HTTPException) as ctx:
                limiter(req_a)
            self.assertEqual(ctx.exception.status_code, 429)

            # Client B is unaffected by Client A's exhaustion.
            limiter(req_b)
            limiter(req_b)

    def test_in_memory_limiter_enforces_max_keys_bound(self):
        limiter = InMemoryRateLimiter(
            max_requests=5,
            window_seconds=60,
            name="bounded-test",
            max_keys=4,
        )
        for i in range(20):
            limiter(_make_request(f"203.0.113.{i + 1}"))
        self.assertLessEqual(len(limiter.requests), 4)

    async def test_redis_strict_fallback_tightens_ai_limit_and_reports_degraded_health(self):
        reset_rate_limiter_status()
        limiter = RedisRateLimiter(
            name="ai_question_test",
            max_requests=6,
            window_seconds=60,
            redis_url="redis://127.0.0.1:6379/0",
            strict_fallback=True,
        )
        # Strict fallback halves (or divides by WORKERS) to prevent silent quota amplification.
        self.assertEqual(limiter.fallback_max_requests, 3)

        failing_redis = AsyncMock()
        failing_redis.eval.side_effect = ConnectionError("Redis unavailable")
        req = _make_request("203.0.113.77")

        with patch(
            "backend.security.rate_limiter.get_redis_client",
            return_value=failing_redis,
        ):
            for _ in range(3):
                await limiter(req)

            status = get_rate_limiter_status()
            self.assertTrue(status["degraded"])
            self.assertGreaterEqual(status["fallback_events"], 3)

            # 4th request rejected under stricter fallback cap (3, not 6).
            with self.assertRaises(HTTPException) as ctx:
                await limiter(req)
            self.assertEqual(ctx.exception.status_code, 429)

        # Verify recovery clears degraded status.
        healthy_redis = AsyncMock()
        healthy_redis.eval.return_value = (1, 1)
        with patch(
            "backend.security.rate_limiter.get_redis_client",
            return_value=healthy_redis,
        ):
            await limiter(req)

        self.assertFalse(get_rate_limiter_status()["degraded"])

    def test_render_blueprint_keyvalue_configuration(self):
        with open(settings.PROJECT_ROOT / "render.yaml", encoding="utf-8") as handle:
            blueprint = yaml.safe_load(handle)

        services = {s["name"]: s for s in blueprint["services"]}
        backend_svc = services["bible-ai-companion"]
        kv_svc = services["sheeps-ratelimit"]

        self.assertEqual(kv_svc["type"], "keyvalue")
        self.assertEqual(kv_svc["plan"], "free")
        self.assertEqual(kv_svc["ipAllowList"], [])
        self.assertEqual(kv_svc["region"], backend_svc["region"])

        env_by_key = {item["key"]: item for item in backend_svc["envVars"]}
        self.assertEqual(
            env_by_key["REDIS_URL"]["fromService"],
            {
                "type": "keyvalue",
                "name": "sheeps-ratelimit",
                "property": "connectionString",
            },
        )
        self.assertIn("10.0.0.0/8", env_by_key["TRUSTED_PROXIES"]["value"])

    def test_health_endpoint_reports_non_sensitive_rate_limiter_status(self):
        with TestClient(app) as client:
            response = client.get("/api/health")
            self.assertEqual(response.status_code, 200)
            body = response.json()
            self.assertIn("rate_limiter", body)
            self.assertIn(body["rate_limiter"]["backend"], {"redis", "memory"})
            self.assertIsInstance(body["rate_limiter"]["degraded"], bool)
            self.assertNotIn("redis://", str(body))


if __name__ == "__main__":
    unittest.main()
