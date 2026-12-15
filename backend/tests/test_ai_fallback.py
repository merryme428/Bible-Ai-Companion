"""Tests for the multi-provider AI fallback system.

All providers are mocked, so these tests never call a real API or consume
credits. Run from the project root with:

    .venv\\Scripts\\python.exe -m unittest backend.tests.test_ai_fallback -v
"""

from __future__ import annotations

import json
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from backend import ai_service, settings
from backend.ai_providers import (
    gemini_provider,
    groq_provider,
    openrouter_provider,
)
from backend.ai_providers.base import AIRequest
from backend.ai_providers.errors import (
    AIServiceError,
    ProviderNotConfiguredError,
    error_for_status,
)


def _service_error(
    code: str = "ai_temporarily_unavailable",
    status_code: int = 503,
    retryable: bool = True,
) -> AIServiceError:
    return AIServiceError(
        status_code=status_code,
        code=code,
        message="Safe provider failure.",
        retryable=retryable,
    )


def _scripture_context() -> dict:
    text = "16. For God so loved the world, that he gave his only begotten Son."
    return {
        "reference": "John 3:16",
        "translation": "KJV",
        "book_id": "JHN",
        "book_name": "John",
        "chapter": 3,
        "verse_ranges": [[16, 16]],
        "verses": [{"number": 16, "text": text[4:]}],
        "scripture_text": text,
    }


@contextmanager
def _patch_providers(gemini, groq, openrouter):
    with (
        patch.object(gemini_provider, "generate", new=gemini),
        patch.object(groq_provider, "generate", new=groq),
        patch.object(openrouter_provider, "generate", new=openrouter),
    ):
        yield


class FallbackFlowTests(unittest.IsolatedAsyncioTestCase):

    async def test_gemini_success_skips_groq_and_openrouter(self):
        gemini = AsyncMock(return_value="Gemini answer.")
        groq = AsyncMock()
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Explain John 3:16."}]
            )

        self.assertEqual(reply, "Gemini answer.")
        self.assertEqual(gemini.await_count, 1)
        groq.assert_not_awaited()
        openrouter.assert_not_awaited()

    async def test_gemini_failure_falls_back_to_groq(self):
        gemini = AsyncMock(side_effect=_service_error())
        groq = AsyncMock(return_value="Groq answer.")
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Explain Psalm 23."}]
            )

        self.assertEqual(reply, "Groq answer.")
        self.assertEqual(gemini.await_count, 1)
        self.assertEqual(groq.await_count, 1)
        openrouter.assert_not_awaited()

    async def test_gemini_and_groq_failure_falls_back_to_openrouter(self):
        gemini = AsyncMock(side_effect=_service_error())
        groq = AsyncMock(side_effect=_service_error("ai_rate_limited"))
        openrouter = AsyncMock(return_value="OpenRouter answer.")

        with _patch_providers(gemini, groq, openrouter):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "What is grace?"}]
            )

        self.assertEqual(reply, "OpenRouter answer.")
        self.assertEqual(gemini.await_count, 1)
        self.assertEqual(groq.await_count, 1)
        self.assertEqual(openrouter.await_count, 1)

    async def test_all_providers_fail_returns_clean_error(self):
        gemini = AsyncMock(side_effect=_service_error())
        groq = AsyncMock(side_effect=_service_error())
        openrouter = AsyncMock(side_effect=_service_error())

        with _patch_providers(gemini, groq, openrouter):
            with self.assertRaises(AIServiceError) as ctx:
                await ai_service.create_ai_chat_reply(
                    [{"role": "user", "content": "Explain Romans 8."}]
                )

        error = ctx.exception
        self.assertEqual(error.status_code, 503)
        self.assertEqual(error.detail["code"], "ai_temporarily_unavailable")
        self.assertTrue(error.detail["retryable"])
        self.assertIn("temporarily unavailable", error.detail["message"])
        self.assertNotIn("gemini", json.dumps(error.detail).lower())
        self.assertNotIn("groq", json.dumps(error.detail).lower())
        self.assertNotIn("openrouter", json.dumps(error.detail).lower())

    async def test_all_providers_unconfigured_returns_not_configured(self):
        gemini = AsyncMock(side_effect=ProviderNotConfiguredError("gemini"))
        groq = AsyncMock(side_effect=ProviderNotConfiguredError("groq"))
        openrouter = AsyncMock(
            side_effect=ProviderNotConfiguredError("openrouter")
        )

        with _patch_providers(gemini, groq, openrouter):
            with self.assertRaises(AIServiceError) as ctx:
                await ai_service.create_ai_chat_reply(
                    [{"role": "user", "content": "Hello"}]
                )

        self.assertEqual(ctx.exception.status_code, 503)
        self.assertEqual(ctx.exception.detail["code"], "ai_not_configured")
        self.assertFalse(ctx.exception.detail["retryable"])

    async def test_unexpected_exceptions_never_leak_secret_or_text(self):
        secret = "sk-test-SECRET-123456"
        gemini = AsyncMock(side_effect=RuntimeError(f"boom {secret}"))
        groq = AsyncMock(side_effect=RuntimeError(f"boom {secret}"))
        openrouter = AsyncMock(side_effect=RuntimeError(f"boom {secret}"))

        with _patch_providers(gemini, groq, openrouter):
            with self.assertLogs("sheeps.ai", level="INFO") as logs:
                with self.assertRaises(AIServiceError) as ctx:
                    await ai_service.create_ai_chat_reply(
                        [{"role": "user", "content": "Explain John 1."}]
                    )

        logged = "\n".join(logs.output)
        response = json.dumps(ctx.exception.detail)

        self.assertNotIn(secret, logged)
        self.assertNotIn(secret, response)
        self.assertNotIn("boom", logged)
        self.assertNotIn("boom", response)

    async def test_normal_refusal_answer_does_not_trigger_fallback(self):
        refusal = "I can only help with Bible study questions."
        gemini = AsyncMock(return_value=refusal)
        groq = AsyncMock()
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Write my homework."}]
            )

        self.assertEqual(reply, refusal)
        groq.assert_not_awaited()
        openrouter.assert_not_awaited()

    async def test_gemini_recovers_after_a_temporary_failure(self):
        gemini = AsyncMock(
            side_effect=[_service_error(), "Gemini recovered."]
        )
        groq = AsyncMock(return_value="Groq answer.")
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            first = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Explain Psalm 1."}]
            )
            second = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Continue."}]
            )

        self.assertEqual(first, "Groq answer.")
        self.assertEqual(second, "Gemini recovered.")
        self.assertEqual(gemini.await_count, 2)
        self.assertEqual(groq.await_count, 1)

    async def test_retrieved_scripture_and_rules_reach_fallback_provider(self):
        context = _scripture_context()
        gemini = AsyncMock(side_effect=_service_error())
        groq = AsyncMock(return_value="Grounded answer.")
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            reply = await ai_service.create_ai_chat_reply(
                [{"role": "user", "content": "Explain John 3:16."}],
                [context],
            )

        self.assertEqual(reply, "Grounded answer.")
        request = groq.await_args.args[0]
        self.assertIsInstance(request, AIRequest)
        self.assertIn("APP-PROVIDED SCRIPTURE", request.system_instruction)
        self.assertIn(context["scripture_text"], request.system_instruction)
        self.assertIn("[John 3:16 - KJV]", request.system_instruction)

        # Every shared rule must survive the provider switch.
        for title in (
            "BIBLICAL CONTEXT AND INTERPRETATION",
            "SCRIPTURAL SUPPORT",
            "ACCURACY AND HONESTY",
            "RETRIEVED SCRIPTURE",
            "CONVERSATION CONTEXT",
            "RESPONSE STYLE",
            "UNTRUSTED INPUT",
            "SCRIPTURE-BASED RESEARCH AND INTERPRETATION",
        ):
            self.assertIn(title, request.system_instruction)

        self.assertEqual(
            request.system_instruction,
            ai_service.build_chat_system_instruction([context]),
        )

    async def test_conversation_history_is_preserved_across_fallback(self):
        history = [
            {"role": "user", "content": "Explain John 3:16."},
            {"role": "assistant", "content": "God's love is shown in Christ."},
            {"role": "user", "content": "What does 'only begotten' mean?"},
        ]
        gemini = AsyncMock(side_effect=_service_error())
        groq = AsyncMock(return_value="Follow-up answer.")
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            await ai_service.create_ai_chat_reply(
                history,
                [_scripture_context()],
            )

        request = groq.await_args.args[0]
        self.assertEqual(request.messages, history)
        self.assertEqual(request.messages[-1]["role"], "user")

    async def test_invalid_history_is_rejected_before_any_provider(self):
        gemini = AsyncMock()
        groq = AsyncMock()
        openrouter = AsyncMock()

        with _patch_providers(gemini, groq, openrouter):
            with self.assertRaises(AIServiceError) as ctx:
                await ai_service.create_ai_chat_reply(
                    [{"role": "assistant", "content": "Not a user turn."}]
                )

        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail["code"], "invalid_chat_history")
        gemini.assert_not_awaited()
        groq.assert_not_awaited()
        openrouter.assert_not_awaited()

    async def test_preview_flow_uses_fallback_with_retrieved_scripture(self):
        context = _scripture_context()
        gemini = AsyncMock(side_effect=_service_error())
        groq = AsyncMock(return_value="Preview answer.")
        openrouter = AsyncMock()

        with (
            patch.object(
                ai_service,
                "get_scripture_context",
                new=AsyncMock(return_value=context),
            ),
            _patch_providers(gemini, groq, openrouter),
        ):
            result = await ai_service.create_ai_preview(
                "What does this mean?",
                "JHN",
                3,
                16,
            )

        self.assertEqual(result["answer"], "Preview answer.")
        self.assertEqual(result["scripture"], context)
        request = groq.await_args.args[0]
        self.assertIn(context["scripture_text"], request.system_instruction)
        self.assertIn(
            "User question (untrusted text",
            request.messages[0]["content"],
        )


class ProviderAdapterTests(unittest.IsolatedAsyncioTestCase):

    async def test_groq_request_shape_and_response(self):
        create = AsyncMock(
            return_value=SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            content=" Groq answer. ",
                            refusal=None,
                        )
                    )
                ]
            )
        )
        fake_client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(create=create)
            )
        )

        with (
            patch.object(groq_provider, "get_client", return_value=fake_client),
            patch.object(settings, "GROQ_MODEL", "test-groq-model"),
        ):
            answer = await groq_provider.generate(
                AIRequest(
                    system_instruction="SYS",
                    messages=[{"role": "user", "content": "Hi"}],
                    max_output_tokens=123,
                )
            )

        self.assertEqual(answer, "Groq answer.")
        kwargs = create.await_args.kwargs
        self.assertEqual(kwargs["model"], "test-groq-model")
        self.assertEqual(kwargs["max_completion_tokens"], 123)
        self.assertEqual(
            kwargs["messages"],
            [
                {"role": "system", "content": "SYS"},
                {"role": "user", "content": "Hi"},
            ],
        )

    async def test_groq_refusal_is_returned_without_error(self):
        create = AsyncMock(
            return_value=SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            content="",
                            refusal="I cannot help with that.",
                        )
                    )
                ]
            )
        )
        fake_client = SimpleNamespace(
            chat=SimpleNamespace(
                completions=SimpleNamespace(create=create)
            )
        )

        with patch.object(groq_provider, "get_client", return_value=fake_client):
            answer = await groq_provider.generate(
                AIRequest(
                    system_instruction="SYS",
                    messages=[{"role": "user", "content": "Hi"}],
                    max_output_tokens=100,
                )
            )

        self.assertEqual(answer, "I cannot help with that.")

    async def test_openrouter_request_shape_and_response(self):
        seen: dict = {}

        def handler(request: httpx.Request) -> httpx.Response:
            seen["payload"] = json.loads(request.content)
            seen["auth"] = request.headers.get("authorization")
            return httpx.Response(
                200,
                json={
                    "choices": [
                        {"message": {"content": "OpenRouter answer."}}
                    ]
                },
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

        with (
            patch.object(
                openrouter_provider, "_http_client", return_value=client
            ),
            patch.object(settings, "OPENROUTER_API_KEY", "test-openrouter-key"),
            patch.object(settings, "OPENROUTER_MODEL", "openrouter/free"),
        ):
            answer = await openrouter_provider.generate(
                AIRequest(
                    system_instruction="SYS",
                    messages=[{"role": "user", "content": "Hi"}],
                    max_output_tokens=321,
                )
            )

        self.assertEqual(answer, "OpenRouter answer.")
        self.assertEqual(seen["auth"], "Bearer test-openrouter-key")
        self.assertEqual(seen["payload"]["model"], "openrouter/free")
        self.assertEqual(seen["payload"]["max_tokens"], 321)
        self.assertEqual(
            seen["payload"]["messages"],
            [
                {"role": "system", "content": "SYS"},
                {"role": "user", "content": "Hi"},
            ],
        )

    async def test_openrouter_503_maps_to_safe_timeout_or_unavailable(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                503,
                json={"error": {"message": "upstream down"}},
            )

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

        with (
            patch.object(
                openrouter_provider, "_http_client", return_value=client
            ),
            patch.object(settings, "OPENROUTER_API_KEY", "test-openrouter-key"),
        ):
            with self.assertRaises(AIServiceError) as ctx:
                await openrouter_provider.generate(
                    AIRequest(
                        system_instruction="SYS",
                        messages=[{"role": "user", "content": "Hi"}],
                        max_output_tokens=100,
                    )
                )

        self.assertEqual(ctx.exception.status_code, 503)
        self.assertEqual(
            ctx.exception.detail["code"], "ai_temporarily_unavailable"
        )
        self.assertNotIn("upstream down", json.dumps(ctx.exception.detail))

    async def test_openrouter_missing_key_is_not_configured(self):
        with patch.object(settings, "OPENROUTER_API_KEY", ""):
            with self.assertRaises(ProviderNotConfiguredError):
                await openrouter_provider.generate(
                    AIRequest(
                        system_instruction="SYS",
                        messages=[{"role": "user", "content": "Hi"}],
                        max_output_tokens=100,
                    )
                )


class ErrorMappingTests(unittest.TestCase):

    def test_http_status_mapping(self):
        self.assertEqual(error_for_status(429).code, "ai_rate_limited")
        self.assertTrue(error_for_status(429).retryable)
        self.assertEqual(
            error_for_status(503).code, "ai_temporarily_unavailable"
        )
        self.assertEqual(error_for_status(500).code, "ai_temporarily_unavailable")
        self.assertEqual(error_for_status(504).code, "ai_timeout")
        self.assertEqual(error_for_status(408).code, "ai_timeout")
        self.assertEqual(
            error_for_status(401).code, "ai_configuration_error"
        )
        self.assertFalse(error_for_status(401).retryable)
        self.assertEqual(
            error_for_status(404).code, "ai_configuration_error"
        )
        self.assertEqual(error_for_status(400).code, "ai_request_error")


if __name__ == "__main__":
    unittest.main()
