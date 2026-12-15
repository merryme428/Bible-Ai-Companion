"""OpenRouter provider (second fallback), using its OpenAI-compatible API."""

from __future__ import annotations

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


logger = logging.getLogger("sheeps.ai.providers.openrouter")


def _http_client() -> httpx.AsyncClient:
    """Return an isolated client; tests replace this with a mock transport."""

    return httpx.AsyncClient(
        timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
        trust_env=False,
        follow_redirects=False,
    )


def _headers(api_key: str) -> dict[str, str]:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    # Optional attribution headers used by OpenRouter for app rankings.
    if settings.OPENROUTER_SITE_URL:
        headers["HTTP-Referer"] = settings.OPENROUTER_SITE_URL

    if settings.OPENROUTER_APP_NAME:
        headers["X-Title"] = settings.OPENROUTER_APP_NAME

    return headers


def _build_messages(request: AIRequest) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": request.system_instruction},
        *request.messages,
    ]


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


async def generate(request: AIRequest) -> str:
    """Generate one answer through OpenRouter's chat completions endpoint."""

    api_key = (settings.OPENROUTER_API_KEY or "").strip()

    if not api_key:
        raise ProviderNotConfiguredError("openrouter")

    payload = {
        "model": settings.OPENROUTER_MODEL,
        "messages": _build_messages(request),
        "max_tokens": request.max_output_tokens,
    }

    try:
        async with _http_client() as client:
            response = await client.post(
                f"{settings.OPENROUTER_BASE_URL.rstrip('/')}/chat/completions",
                headers=_headers(api_key),
                json=payload,
            )
    except httpx.TimeoutException as error:
        logger.error(
            "OpenRouter request timed out after %s seconds.",
            settings.AI_REQUEST_TIMEOUT_SECONDS,
        )
        raise timeout_error() from error
    except httpx.TransportError as error:
        logger.warning(
            "OpenRouter request could not connect (%s).",
            type(error).__name__,
        )
        raise unavailable_error() from error
    except Exception as error:
        logger.warning(
            "OpenRouter request failed (%s).",
            type(error).__name__,
        )
        raise AIServiceError(
            status_code=502,
            code="ai_error",
            message="The AI service could not complete your request.",
            retryable=False,
        ) from error

    if response.status_code >= 400:
        logger.warning(
            "OpenRouter returned HTTP %s.",
            response.status_code,
        )
        raise error_for_status(response.status_code)

    try:
        data = response.json()
    except ValueError as error:
        logger.warning("OpenRouter returned invalid JSON.")
        raise request_error() from error

    if not isinstance(data, dict):
        raise request_error()

    # Some OpenRouter errors arrive with a 200 body containing an error.
    if data.get("error"):
        upstream_code = None

        if isinstance(data["error"], dict):
            upstream_code = data["error"].get("code")

        if isinstance(upstream_code, int):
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
        and finish_reason.lower() == "content_filter"
    ):
        return SAFE_REFUSAL_MESSAGE

    raise empty_response_error()
