"""Groq provider (first fallback), using the official async SDK."""

from __future__ import annotations

import asyncio
import logging

from backend import settings
from backend.ai_providers.base import AIRequest, SAFE_REFUSAL_MESSAGE
from backend.ai_providers.errors import (
    AIServiceError,
    ProviderNotConfiguredError,
    empty_response_error,
    error_for_status,
    timeout_error,
    unavailable_error,
)

try:
    from groq import APIConnectionError, APITimeoutError, AsyncGroq
except ImportError:  # pragma: no cover - dependency is listed in requirements
    AsyncGroq = None
    _GROQ_TIMEOUT_ERRORS: tuple[type[BaseException], ...] = ()
    _GROQ_CONNECTION_ERRORS: tuple[type[BaseException], ...] = ()
else:
    _GROQ_TIMEOUT_ERRORS = (APITimeoutError,)
    _GROQ_CONNECTION_ERRORS = (APIConnectionError,)


logger = logging.getLogger("sheeps.ai.providers.groq")

_client = None


def get_client():
    """Create the Groq client lazily so a missing key never crashes startup."""

    global _client

    if AsyncGroq is None:
        raise ProviderNotConfiguredError("groq")

    if _client is None:
        api_key = (settings.GROQ_API_KEY or "").strip()

        if not api_key:
            raise ProviderNotConfiguredError("groq")

        # The fallback chain handles availability, so the SDK must not add
        # its own hidden retries on top of it.
        _client = AsyncGroq(
            api_key=api_key,
            base_url=settings.GROQ_BASE_URL,
            max_retries=0,
        )

    return _client


def _classify_groq_error(error: Exception) -> AIServiceError:
    status_code = getattr(error, "status_code", None)

    if isinstance(status_code, int):
        return error_for_status(status_code)

    if isinstance(error, _GROQ_TIMEOUT_ERRORS) or isinstance(
        error, asyncio.TimeoutError
    ):
        return timeout_error()

    if isinstance(error, _GROQ_CONNECTION_ERRORS):
        return unavailable_error()

    return AIServiceError(
        status_code=502,
        code="ai_error",
        message="The AI service could not complete your request.",
        retryable=False,
    )


def _build_messages(request: AIRequest) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": request.system_instruction},
        *request.messages,
    ]


async def generate(request: AIRequest) -> str:
    """Generate one answer with Groq's OpenAI-compatible chat endpoint."""

    client = get_client()

    try:
        response = await asyncio.wait_for(
            client.chat.completions.create(
                model=settings.GROQ_MODEL,
                messages=_build_messages(request),
                max_completion_tokens=request.max_output_tokens,
                timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
            ),
            timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError as error:
        logger.error(
            "Groq request timed out after %s seconds.",
            settings.AI_REQUEST_TIMEOUT_SECONDS,
        )
        raise timeout_error() from error
    except Exception as error:
        logger.warning(
            "Groq request failed (%s, status=%s).",
            type(error).__name__,
            getattr(error, "status_code", None),
        )
        raise _classify_groq_error(error) from error

    choices = getattr(response, "choices", None) or []

    if not choices:
        raise empty_response_error()

    message = getattr(choices[0], "message", None)

    if message is None:
        raise empty_response_error()

    content = getattr(message, "content", None)

    if isinstance(content, list):
        content = "".join(
            str(part.get("text") or "")
            for part in content
            if isinstance(part, dict)
        )

    # A policy refusal is a valid answer, not a technical failure. Returning
    # it avoids asking another provider the same question.
    refusal = getattr(message, "refusal", None)

    if isinstance(content, str) and content.strip():
        return content.strip()

    if isinstance(refusal, str) and refusal.strip():
        return refusal.strip()

    finish_reason = getattr(choices[0], "finish_reason", None)

    if (
        isinstance(finish_reason, str)
        and finish_reason.lower() == "content_filter"
    ):
        return SAFE_REFUSAL_MESSAGE

    raise empty_response_error()
