"""Gemini provider (primary).

This module owns the existing Gemini client, retry policy, truncation
handling, and error classification. It is intentionally provider-specific;
the shared system instructions live in ``backend.ai_service``.
"""

from __future__ import annotations

import asyncio
import logging
import re

from google import genai
from google.genai import errors as genai_errors
from google.genai import types
import httpx

try:
    import httpx2
    _TRANSPORT_ERRORS: tuple[type[BaseException], ...] = (
        ConnectionError,
        httpx.TransportError,
        httpx2.TransportError,
    )
except ImportError:
    _TRANSPORT_ERRORS = (ConnectionError, httpx.TransportError)

from backend import settings
from backend.ai_providers.base import AIRequest, SAFE_REFUSAL_MESSAGE
from backend.ai_providers.errors import (
    AIServiceError,
    ProviderNotConfiguredError,
)
from backend.ai_providers.policy import (
    AI_MAX_ATTEMPTS,
    RETRYABLE_STATUS_CODES,
    backoff_delay,
)


logger = logging.getLogger("sheeps.ai")

TRUNCATION_NOTICE = (
    "\n\n*(This answer was shortened. Ask me to continue for more.)*"
)

# Finish reasons that mean the provider deliberately declined to answer.
_POLICY_FINISH_REASONS = frozenset({
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
})

# Gemini 3.x models use thinking_level (thinking_budget is unsupported and
# errors if combined with thinking_level). Flash-Lite defaults to MINIMAL.
AI_THINKING_LEVEL = "MINIMAL"

_client: genai.Client | None = None


def get_client() -> genai.Client:
    """
    Creates the Gemini client on first use, so a missing key no longer
    crashes the whole app at import time.
    """
    global _client

    if _client is None:
        api_key = (settings.GEMINI_API_KEY or "").strip()

        if not api_key:
            raise ProviderNotConfiguredError("gemini")

        _client = genai.Client(api_key=api_key)

    return _client


def _generation_config(
    system_instruction: str,
    max_output_tokens: int,
) -> types.GenerateContentConfig:
    """
    Shared config for every Gemini call.

    - No temperature: Gemini 3.5 Flash-Lite ignores custom temperature/top-k/
      top-p values.
    - thinking_level, not thinking_budget: thinking_budget is unsupported on
      Gemini 3.x and sending both returns a 400.
    """

    return types.GenerateContentConfig(
        system_instruction=system_instruction,
        max_output_tokens=max_output_tokens,
        thinking_config=types.ThinkingConfig(thinking_level=AI_THINKING_LEVEL),
    )


def _classify_gemini_error(error: Exception) -> tuple[bool, AIServiceError]:
    """Classify an upstream exception as (should_retry, structured_http_error)."""

    if isinstance(error, genai_errors.ServerError) or (
        isinstance(error, genai_errors.APIError)
        and getattr(error, "code", None) in RETRYABLE_STATUS_CODES
    ):
        upstream_code = getattr(error, "code", None)
        if upstream_code == 504:
            return True, AIServiceError(
                status_code=504,
                code="ai_timeout",
                message="The AI service timed out. Please try again in a moment.",
                retryable=True,
                headers={"Retry-After": "5"},
            )
        return True, AIServiceError(
            status_code=503,
            code="ai_temporarily_unavailable",
            message=(
                "Sheep's AI is temporarily unavailable right now. "
                "Please try again in a moment."
            ),
            retryable=True,
            headers={"Retry-After": "5"},
        )

    if isinstance(error, genai_errors.APIError):
        upstream_code = getattr(error, "code", None)
        if upstream_code == 429:
            return False, AIServiceError(
                status_code=503,
                code="ai_rate_limited",
                message=(
                    "The AI service is busy right now. "
                    "Please wait a moment and try again."
                ),
                retryable=True,
                headers={"Retry-After": "10"},
            )

        if upstream_code in {401, 403, 404}:
            return False, AIServiceError(
                status_code=502,
                code="ai_configuration_error",
                message=(
                    "The AI service could not process the request due to a "
                    "server configuration error."
                ),
                retryable=False,
            )

        return False, AIServiceError(
            status_code=502,
            code="ai_request_error",
            message="The AI service rejected this request.",
            retryable=False,
        )

    if isinstance(error, _TRANSPORT_ERRORS):
        return True, AIServiceError(
            status_code=503,
            code="ai_temporarily_unavailable",
            message=(
                "Sheep's AI could not be reached right now. "
                "Please try again in a moment."
            ),
            retryable=True,
            headers={"Retry-After": "5"},
        )

    return False, AIServiceError(
        status_code=502,
        code="ai_error",
        message="The AI service could not complete your request.",
        retryable=False,
    )


def _finish_reason(response) -> str:
    candidates = getattr(response, "candidates", None) or []
    if not candidates:
        return ""

    reason = candidates[0].finish_reason
    return getattr(reason, "name", str(reason)).upper()


def _was_truncated(response) -> bool:
    """True when Gemini stopped because it hit max_output_tokens."""

    return _finish_reason(response) == "MAX_TOKENS"


def _trim_to_last_sentence(text: str) -> str:
    """Cut a truncated answer back to its last complete sentence."""

    match = re.search(r"^(.*[.!?][\"\u201d')\]]*)\s", text + " ", re.S)
    if not match:
        return text

    trimmed = match.group(1).rstrip()

    # If the whole answer is one giant sentence, keep it rather than
    # throwing most of it away.
    if len(trimmed) < len(text) * 0.5:
        return text

    return trimmed


def _max_attempts() -> int:
    """Use one attempt when a fallback can take over immediately."""

    fallback_configured = bool(
        (settings.GROQ_API_KEY or "").strip()
        or (settings.OPENROUTER_API_KEY or "").strip()
        or (settings.NVIDIA_API_KEY or "").strip()
    )

    return 1 if fallback_configured else AI_MAX_ATTEMPTS


async def _generate_content_with_retry(
    client: genai.Client,
    *,
    contents,
    config: types.GenerateContentConfig,
    context_label: str,
    max_output_tokens: int,
) -> str:
    """Call Gemini with bounded retries on transient server/transport errors."""

    max_attempts = _max_attempts()

    for attempt in range(max_attempts):
        try:
            response = await asyncio.wait_for(
                client.aio.models.generate_content(
                    model=settings.GEMINI_MODEL,
                    contents=contents,
                    config=config,
                ),
                timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
            )
        except asyncio.TimeoutError as error:
            logger.error(
                "%s timed out after %s seconds.",
                context_label,
                settings.AI_REQUEST_TIMEOUT_SECONDS,
            )
            raise AIServiceError(
                status_code=504,
                code="ai_timeout",
                message="The AI service timed out. Please try again.",
                retryable=True,
                headers={"Retry-After": "5"},
            ) from error
        except Exception as error:
            should_retry, mapped_error = _classify_gemini_error(error)

            if should_retry and attempt < max_attempts - 1:
                delay = backoff_delay(attempt)
                logger.warning(
                    "%s failed with %s (code=%s, attempt %d/%d); retrying in %.2fs",
                    context_label,
                    type(error).__name__,
                    getattr(error, "code", None),
                    attempt + 1,
                    max_attempts,
                    delay,
                )
                await asyncio.sleep(delay)
                continue

            logger.error(
                "%s failed (%s, code=%s, attempts=%d)",
                context_label,
                type(error).__name__,
                getattr(error, "code", None),
                attempt + 1,
            )
            raise mapped_error from error

        answer = (response.text or "").strip()

        if not answer:
            finish_reason = _finish_reason(response)

            if finish_reason in _POLICY_FINISH_REASONS:
                logger.info(
                    "%s returned a policy refusal (%s).",
                    context_label,
                    finish_reason,
                )
                return SAFE_REFUSAL_MESSAGE

            raise AIServiceError(
                status_code=502,
                code="ai_empty_response",
                message="The AI service returned an empty answer. Please try again.",
                retryable=True,
            )

        if _was_truncated(response):
            logger.warning(
                "%s hit max_output_tokens (%d); answer truncated.",
                context_label,
                max_output_tokens,
            )
            answer = _trim_to_last_sentence(answer) + TRUNCATION_NOTICE

        return answer

    # Unreachable because the loop either returns or raises on the final attempt.
    raise AIServiceError(  # pragma: no cover
        status_code=503,
        code="ai_temporarily_unavailable",
        message="The AI service is unavailable right now. Please try again.",
        retryable=True,
    )


async def generate(request: AIRequest) -> str:
    """Generate one answer with Gemini."""

    client = get_client()

    contents = [
        types.Content(
            role="user" if message["role"] == "user" else "model",
            parts=[types.Part(text=message["content"])],
        )
        for message in request.messages
    ]

    return await _generate_content_with_retry(
        client,
        contents=contents,
        config=_generation_config(
            request.system_instruction,
            request.max_output_tokens,
        ),
        context_label=request.context_label,
        max_output_tokens=request.max_output_tokens,
    )
