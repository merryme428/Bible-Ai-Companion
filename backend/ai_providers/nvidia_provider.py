"""NVIDIA NIM provider (third fallback), using its chat completions API.

The hosted NIM endpoint is OpenAI-compatible:

    POST https://integrate.api.nvidia.com/v1/chat/completions
    Authorization: Bearer $NVIDIA_API_KEY

This module reuses the shared ``AIRequest`` built by ``backend.ai_service``,
so system instructions, conversation history, and Scripture retrieved through
``fetch_bible_data()`` are identical to every other provider.
"""

from __future__ import annotations

import asyncio
import logging

import httpx

from backend import settings
from backend.ai_providers.base import AIRequest, SAFE_REFUSAL_MESSAGE
from backend.ai_providers.errors import (
    AIServiceError,
    ProviderNotConfiguredError,
    empty_response_error,
    error_for_status,
    request_error,
    timeout_error,
    unavailable_error,
)


logger = logging.getLogger("sheeps.ai.providers.nvidia")

_CHAT_COMPLETIONS_PATH = "/chat/completions"

# The default Nemotron Lightning model accepts an optional thinking toggle.
# Disabling it keeps replies fast and focused on the final Bible-study answer.
# Only sent for the known model because other NIM models do not share the same
# request schema and may reject model-specific fields.
_THINKING_DISABLED_MODELS = frozenset({
    "nvidia/nemotron-3.5-lightning-30b-a3b",
})


def _http_client() -> httpx.AsyncClient:
    """Return an isolated client; tests replace this with a mock transport."""

    return httpx.AsyncClient(
        timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
        trust_env=False,
        follow_redirects=False,
    )


def _headers(api_key: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }


def _build_messages(request: AIRequest) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": request.system_instruction},
        *request.messages,
    ]


def _build_payload(request: AIRequest) -> dict:
    payload: dict = {
        "model": settings.NVIDIA_MODEL,
        "messages": _build_messages(request),
        "max_tokens": request.max_output_tokens,
        "stream": False,
    }

    if settings.NVIDIA_MODEL in _THINKING_DISABLED_MODELS:
        payload["chat_template_kwargs"] = {"enable_thinking": False}

    return payload


def _extract_content(message: dict) -> str:
    content = message.get("content")

    if isinstance(content, str):
        return content.strip()

    if isinstance(content, list):
        return "".join(
            str(part.get("text") or "")
            for part in content
            if isinstance(part, dict)
        ).strip()

    return ""


def _upstream_error_status(error_body) -> int | None:
    if not isinstance(error_body, dict):
        return None

    for key in ("code", "status", "status_code"):
        value = error_body.get(key)

        if isinstance(value, int):
            return value

        if isinstance(value, str) and value.isdigit():
            return int(value)

    return None


async def generate(request: AIRequest) -> str:
    """Generate one answer through NVIDIA NIM's chat completions endpoint."""

    api_key = (settings.NVIDIA_API_KEY or "").strip()

    if not api_key:
        raise ProviderNotConfiguredError("nvidia")

    url = (
        f"{settings.NVIDIA_BASE_URL.rstrip('/')}"
        f"{_CHAT_COMPLETIONS_PATH}"
    )

    try:
        async with _http_client() as client:
            response = await asyncio.wait_for(
                client.post(
                    url,
                    headers=_headers(api_key),
                    json=_build_payload(request),
                ),
                timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
            )
    except (asyncio.TimeoutError, httpx.TimeoutException) as error:
        logger.error(
            "NVIDIA NIM request timed out after %s seconds.",
            settings.AI_REQUEST_TIMEOUT_SECONDS,
        )
        raise timeout_error() from error
    except httpx.TransportError as error:
        logger.warning(
            "NVIDIA NIM request could not connect (%s).",
            type(error).__name__,
        )
        raise unavailable_error() from error
    except Exception as error:
        logger.warning(
            "NVIDIA NIM request failed (%s).",
            type(error).__name__,
        )
        raise AIServiceError(
            status_code=502,
            code="ai_error",
            message="The AI service could not complete your request.",
            retryable=False,
        ) from error

    # NVIDIA may return 202 when a request is queued for polling. This client
    # does not poll, so treat it as a temporary unavailability and fail safely.
    if response.status_code == 202:
        logger.warning("NVIDIA NIM returned a pending HTTP 202 response.")
        raise unavailable_error()

    if response.status_code >= 400:
        logger.warning(
            "NVIDIA NIM returned HTTP %s.",
            response.status_code,
        )
        raise error_for_status(response.status_code)

    try:
        data = response.json()
    except ValueError as error:
        logger.warning("NVIDIA NIM returned invalid JSON.")
        raise request_error() from error

    if not isinstance(data, dict):
        raise request_error()

    # Some OpenAI-compatible gateways return errors inside a 200 body.
    if data.get("error"):
        upstream_code = _upstream_error_status(data["error"])

        if upstream_code is not None:
            raise error_for_status(upstream_code)

        raise request_error()

    choices = data.get("choices") or []

    if not choices or not isinstance(choices[0], dict):
        raise empty_response_error()

    message = choices[0].get("message") or {}

    if not isinstance(message, dict):
        raise empty_response_error()

    content = _extract_content(message)

    if content:
        return content

    # A policy refusal is a valid answer, not a technical failure. Returning
    # it avoids asking another provider the same question.
    refusal = message.get("refusal")

    if isinstance(refusal, str) and refusal.strip():
        return refusal.strip()

    finish_reason = choices[0].get("finish_reason")

    if (
        isinstance(finish_reason, str)
        and finish_reason.lower() in {"content_filter", "safety"}
    ):
        return SAFE_REFUSAL_MESSAGE

    raise empty_response_error()
