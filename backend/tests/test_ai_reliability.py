"""Tests for Gemini retry logic, structured errors, and idempotent chat retries.

Run from the project root with:

    .venv\\Scripts\\python.exe -m unittest backend.tests.test_ai_reliability -v
"""

from __future__ import annotations

import asyncio
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from google.genai import errors as genai_errors

from backend import ai_service, settings
from backend.ai_providers import (
    gemini_provider,
    groq_provider,
    nvidia_provider,
    openrouter_provider,
)
from backend.ai_providers.base import SAFE_REFUSAL_MESSAGE
from backend.ai_assistant.messages.create_message import (
    ai_question_limit,
    user_message_creation_limit,
)
from backend.guest_sessions.guest_service import get_current_guest
from backend.main import app
from database.db_connection import get_db


@contextmanager
def _without_fallback_keys():
    """Keep Gemini-only tests offline even when .env has fallback keys."""

    with (
        patch.object(settings, "GROQ_API_KEY", ""),
        patch.object(settings, "OPENROUTER_API_KEY", ""),
        patch.object(settings, "NVIDIA_API_KEY", ""),
    ):
        yield


class _FakeResult:
    def __init__(self, rows=None, lastrowid=None):
        self._rows = rows or []
        self.lastrowid = lastrowid

    def mappings(self):
        return self

    def all(self):
        return list(self._rows)

    def first(self):
        return self._rows[0] if self._rows else None


class _InMemoryChatStore:
    """In-memory transaction-aware stand-in for ai_conversations / ai_messages."""

    def __init__(self):
        self.conversations = [
            {
                "id": 1,
                "guest_session_id": 10,
                "title": "Test Conversation",
                "created_at": "2026-12-14T00:00:00",
                "updated_at": "2026-12-14T00:00:00",
            }
        ]
        self.committed_messages: list[dict] = []
        self.pending_messages: list[dict] = []
        self._next_id = 1

    def all_visible_messages(self) -> list[dict]:
        return self.committed_messages + self.pending_messages

    def next_id(self) -> int:
        value = self._next_id
        self._next_id += 1
        return value


class _FakeDBSession:
    def __init__(self, store: _InMemoryChatStore):
        self.store = store

    def execute(self, statement, params=None):
        sql = " ".join(str(statement).split())
        params = params or {}

        if "FROM ai_conversations" in sql and sql.startswith("SELECT"):
            cid = params["conversation_id"]
            gid = params["guest_id"]
            rows = [
                c
                for c in self.store.conversations
                if c["id"] == cid and c["guest_session_id"] == gid
            ]
            return _FakeResult(rows)

        if sql.startswith("INSERT INTO ai_messages"):
            role = "user" if "'user'" in sql else "assistant"
            msg_id = self.store.next_id()
            row = {
                "id": msg_id,
                "conversation_id": params["conversation_id"],
                "role": role,
                "content": params["content"],
                "citations": params.get("citations"),
                "created_at": "2026-12-14T00:00:00",
            }
            self.store.pending_messages.append(row)
            return _FakeResult(lastrowid=msg_id)

        if sql.startswith("UPDATE ai_conversations"):
            return _FakeResult()

        if "FROM ai_messages" in sql and "WHERE id = :message_id" in sql:
            mid = params["message_id"]
            cid = params["conversation_id"]
            rows = [
                m
                for m in self.store.all_visible_messages()
                if m["id"] == mid and m["conversation_id"] == cid
            ]
            return _FakeResult(rows)

        if "FROM ai_messages" in sql and "AND id > :user_message_id" in sql:
            uid = params["user_message_id"]
            cid = params["conversation_id"]
            rows = [
                m
                for m in self.store.all_visible_messages()
                if m["conversation_id"] == cid and m["id"] > uid
            ]
            rows.sort(key=lambda m: m["id"])
            return _FakeResult(rows[:1])

        if "SELECT role, content FROM ai_messages" in sql:
            cid = params["conversation_id"]
            limit = params.get("limit", 10)
            rows = [
                m
                for m in self.store.all_visible_messages()
                if m["conversation_id"] == cid
            ]
            rows.sort(key=lambda m: m["id"], reverse=True)
            return _FakeResult(rows[:limit])

        if "SELECT citations FROM ai_messages" in sql:
            cid = params["conversation_id"]
            rows = [
                m
                for m in self.store.all_visible_messages()
                if m["conversation_id"] == cid and m["role"] == "assistant"
            ]
            rows.sort(key=lambda m: m["id"], reverse=True)
            return _FakeResult(rows[:1])

        raise AssertionError(f"Unhandled SQL in test fake: {sql}")

    def commit(self):
        if self.store.pending_messages:
            self.store.committed_messages.extend(self.store.pending_messages)
            self.store.pending_messages.clear()

    def rollback(self):
        self.store.pending_messages.clear()


def _server_error(code: int = 503) -> genai_errors.ServerError:
    return genai_errors.ServerError(
        code,
        {"error": {"code": code, "status": "UNAVAILABLE", "message": "Service unavailable"}},
    )


def _client_error(code: int = 400) -> genai_errors.ClientError:
    return genai_errors.ClientError(
        code,
        {"error": {"code": code, "status": "INVALID_ARGUMENT", "message": "Bad request"}},
    )


class GeminiRetryUnitTests(unittest.IsolatedAsyncioTestCase):

    def _mock_client(self, side_effect):
        generate = AsyncMock(side_effect=side_effect)
        client = SimpleNamespace(
            aio=SimpleNamespace(
                models=SimpleNamespace(generate_content=generate)
            )
        )
        return client, generate

    async def test_succeeds_on_first_attempt(self):
        client, generate = self._mock_client([SimpleNamespace(text="Grace and peace.")])

        with (
            _without_fallback_keys(),
            patch.object(gemini_provider, "get_client", return_value=client),
            patch.object(gemini_provider.asyncio, "sleep", new=AsyncMock()) as sleep_mock,
        ):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Explain John 3:16."}]
            )

        self.assertEqual(reply, "Grace and peace.")
        self.assertEqual(generate.await_count, 1)
        sleep_mock.assert_not_awaited()

    async def test_succeeds_after_503_retry_with_backoff(self):
        client, generate = self._mock_client([
            _server_error(503),
            SimpleNamespace(text="Recovered answer."),
        ])

        with (
            _without_fallback_keys(),
            patch.object(gemini_provider, "get_client", return_value=client),
            patch.object(gemini_provider.asyncio, "sleep", new=AsyncMock()) as sleep_mock,
        ):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "What is faith?"}]
            )

        self.assertEqual(reply, "Recovered answer.")
        self.assertEqual(generate.await_count, 2)
        sleep_mock.assert_awaited_once()
        delay = sleep_mock.await_args.args[0]
        self.assertGreater(delay, 0.0)
        self.assertLessEqual(delay, ai_service.AI_RETRY_MAX_DELAY_SECONDS)

    async def test_fails_after_max_retries_with_structured_503(self):
        client, generate = self._mock_client([
            _server_error(503),
            _server_error(503),
            _server_error(503),
        ])

        with (
            _without_fallback_keys(),
            patch.object(gemini_provider, "get_client", return_value=client),
            patch.object(gemini_provider.asyncio, "sleep", new=AsyncMock()) as sleep_mock,
        ):
            with self.assertRaises(ai_service.AIServiceError) as ctx:
                await ai_service.create_ai_chat_reply(
                    [{"role": "user", "content": "Explain Psalm 23."}]
                )

        self.assertEqual(generate.await_count, ai_service.AI_MAX_ATTEMPTS)
        self.assertEqual(sleep_mock.await_count, ai_service.AI_MAX_ATTEMPTS - 1)
        self.assertEqual(ctx.exception.status_code, 503)
        self.assertEqual(ctx.exception.detail["code"], "ai_temporarily_unavailable")
        self.assertTrue(ctx.exception.detail["retryable"])

    async def test_permanent_client_errors_are_not_retried(self):
        for code in (400, 401, 403, 404):
            client, generate = self._mock_client([_client_error(code)])

            with (
                _without_fallback_keys(),
                patch.object(gemini_provider, "get_client", return_value=client),
                patch.object(gemini_provider.asyncio, "sleep", new=AsyncMock()) as sleep_mock,
            ):
                with self.assertRaises(ai_service.AIServiceError) as ctx:
                    await ai_service.create_ai_chat_reply(
                        [{"role": "user", "content": "Explain Romans 8."}]
                    )

            self.assertEqual(generate.await_count, 1)
            sleep_mock.assert_not_awaited()
            self.assertFalse(ctx.exception.detail["retryable"])

    async def test_no_repeated_gemini_retries_when_fallback_is_configured(self):
        client, generate = self._mock_client([_server_error(503)])
        groq = AsyncMock(return_value="Groq answer.")
        openrouter = AsyncMock()
        nvidia = AsyncMock()

        with (
            patch.object(settings, "GROQ_API_KEY", "test-groq-key"),
            patch.object(settings, "OPENROUTER_API_KEY", ""),
            patch.object(settings, "NVIDIA_API_KEY", ""),
            patch.object(gemini_provider, "get_client", return_value=client),
            patch.object(gemini_provider.asyncio, "sleep", new=AsyncMock()) as sleep_mock,
            patch.object(groq_provider, "generate", new=groq),
            patch.object(openrouter_provider, "generate", new=openrouter),
            patch.object(nvidia_provider, "generate", new=nvidia),
        ):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Explain Psalm 23."}]
            )

        self.assertEqual(reply, "Groq answer.")
        self.assertEqual(generate.await_count, 1)
        sleep_mock.assert_not_awaited()
        self.assertEqual(groq.await_count, 1)
        openrouter.assert_not_awaited()
        nvidia.assert_not_awaited()

    async def test_policy_block_returns_refusal_without_fallback(self):
        response = SimpleNamespace(
            text="",
            candidates=[
                SimpleNamespace(
                    finish_reason=SimpleNamespace(name="SAFETY")
                )
            ],
        )
        client, generate = self._mock_client([response])
        groq = AsyncMock()
        openrouter = AsyncMock()
        nvidia = AsyncMock()

        with (
            patch.object(settings, "GROQ_API_KEY", "test-groq-key"),
            patch.object(settings, "OPENROUTER_API_KEY", ""),
            patch.object(settings, "NVIDIA_API_KEY", ""),
            patch.object(gemini_provider, "get_client", return_value=client),
            patch.object(groq_provider, "generate", new=groq),
            patch.object(openrouter_provider, "generate", new=openrouter),
            patch.object(nvidia_provider, "generate", new=nvidia),
        ):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Unrelated request."}]
            )

        self.assertEqual(reply, SAFE_REFUSAL_MESSAGE)
        self.assertEqual(generate.await_count, 1)
        groq.assert_not_awaited()
        openrouter.assert_not_awaited()
        nvidia.assert_not_awaited()


class ChatEndpointReliabilityTests(unittest.TestCase):

    def setUp(self):
        self.store = _InMemoryChatStore()
        app.dependency_overrides[get_db] = self._override_db
        app.dependency_overrides[get_current_guest] = lambda: 10
        app.dependency_overrides[ai_question_limit] = lambda: None
        app.dependency_overrides[user_message_creation_limit] = lambda: None

    def tearDown(self):
        app.dependency_overrides.clear()

    def _override_db(self):
        yield _FakeDBSession(self.store)

    def test_user_message_saved_and_retry_creates_single_assistant_reply(self):
        failing_mock = AsyncMock(
            side_effect=ai_service.AIServiceError(
                status_code=503,
                code="ai_temporarily_unavailable",
                message="Sheep's AI is temporarily unavailable right now.",
                retryable=True,
                headers={"Retry-After": "5"},
            )
        )

        with (
            patch(
                "backend.ai_assistant.messages.create_message.build_chat_scripture_context",
                new=AsyncMock(return_value=[]),
            ),
            patch(
                "backend.ai_assistant.messages.create_message.create_ai_chat_reply",
                new=failing_mock,
            ),
            TestClient(app) as client,
        ):
            response = client.post(
                "/api/ai/conversations/1/messages",
                json={"content": "What does John 3:16 teach?"},
            )

        self.assertEqual(response.status_code, 503)
        detail = response.json()["detail"]
        self.assertEqual(detail["code"], "ai_temporarily_unavailable")
        self.assertTrue(detail["retryable"])
        self.assertEqual(detail["conversation_id"], 1)
        user_msg_id = detail["user_message_id"]

        # Original user message stays committed; no fake assistant row is saved.
        self.assertEqual(len(self.store.committed_messages), 1)
        self.assertEqual(self.store.committed_messages[0]["role"], "user")
        self.assertEqual(
            self.store.committed_messages[0]["content"],
            "What does John 3:16 teach?",
        )

        # Retrying generates exactly one assistant response.
        succeeding_mock = AsyncMock(return_value="God's love is shown in Christ.")
        with (
            patch(
                "backend.ai_assistant.messages.create_message.build_chat_scripture_context",
                new=AsyncMock(return_value=[]),
            ),
            patch(
                "backend.ai_assistant.messages.create_message.create_ai_chat_reply",
                new=succeeding_mock,
            ),
            TestClient(app) as client,
        ):
            retry_first = client.post(
                f"/api/ai/conversations/1/messages/{user_msg_id}/retry"
            )
            retry_second = client.post(
                f"/api/ai/conversations/1/messages/{user_msg_id}/retry"
            )

        self.assertEqual(retry_first.status_code, 200)
        self.assertEqual(retry_second.status_code, 200)
        self.assertEqual(
            retry_first.json()["assistant_message"]["id"],
            retry_second.json()["assistant_message"]["id"],
        )
        # Second retry must reuse the existing assistant reply without calling Gemini.
        self.assertEqual(succeeding_mock.await_count, 1)

        roles = [msg["role"] for msg in self.store.committed_messages]
        self.assertEqual(roles, ["user", "assistant"])

    def test_first_attempt_success_persists_user_and_assistant(self):
        succeeding_mock = AsyncMock(return_value="For God so loved the world.")

        with (
            patch(
                "backend.ai_assistant.messages.create_message.build_chat_scripture_context",
                new=AsyncMock(return_value=[]),
            ),
            patch(
                "backend.ai_assistant.messages.create_message.create_ai_chat_reply",
                new=succeeding_mock,
            ),
            TestClient(app) as client,
        ):
            response = client.post(
                "/api/ai/conversations/1/messages",
                json={"content": "Summarize John 3:16."},
            )

        self.assertEqual(response.status_code, 201)
        body = response.json()
        self.assertEqual(body["status"], "success")
        self.assertEqual(body["data"]["content"], "Summarize John 3:16.")
        self.assertEqual(
            body["assistant_message"]["content"],
            "For God so loved the world.",
        )
        self.assertEqual(
            [m["role"] for m in self.store.committed_messages],
            ["user", "assistant"],
        )

    def test_missing_api_key_fails_fast_without_retry(self):
        with (
            patch.object(gemini_provider, "_client", None),
            patch.object(settings, "GEMINI_API_KEY", ""),
            patch.object(settings, "GROQ_API_KEY", ""),
            patch.object(settings, "OPENROUTER_API_KEY", ""),
            patch.object(settings, "NVIDIA_API_KEY", ""),
            patch.object(gemini_provider.asyncio, "sleep", new=AsyncMock()) as sleep_mock,
        ):
            with self.assertRaises(ai_service.AIServiceError) as ctx:
                asyncio.run(
                    ai_service.create_ai_chat_reply(
                        [{"role": "user", "content": "Hello"}]
                    )
                )

        self.assertEqual(ctx.exception.status_code, 503)
        self.assertEqual(ctx.exception.detail["code"], "ai_not_configured")
        self.assertFalse(ctx.exception.detail["retryable"])
        sleep_mock.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
