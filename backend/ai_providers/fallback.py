"""Centralized provider priority and automatic fallback orchestration.

Order (fixed by product requirements):

1. Gemini     - primary
2. Groq       - first fallback
3. OpenRouter - second fallback
4. NVIDIA NIM - third fallback

Only technical/provider failures advance to the next provider. A normal
answer (including a policy refusal) is returned to the user unchanged.
"""

from __future__ import annotations

import logging

from backend.ai_providers import (
    gemini_provider,
    groq_provider,
    nvidia_provider,
    openrouter_provider,
)
from backend.ai_providers.base import AIRequest
from backend.ai_providers.errors import (
    AIServiceError,
    GENERIC_REQUEST_MESSAGE,
    ProviderNotConfiguredError,
    configuration_error,
    request_error,
    unavailable_error,
)


logger = logging.getLogger("sheeps.ai")


# Ordered pairs keep the priority explicit and let tests patch each module's
# ``generate`` function without re-importing the fallback service.
_PROVIDER_MODULES = (
    ("gemini", gemini_provider),
    ("groq", groq_provider),
    ("openrouter", openrouter_provider),
    ("nvidia", nvidia_provider),
)


def _final_error(
    failures: list[tuple[str, AIServiceError]],
) -> AIServiceError:
    """Choose a safe error after every provider has been tried."""

    meaningful = [
        (name, error)
        for name, error in failures
        if not isinstance(error, ProviderNotConfiguredError)
    ]

    # No provider has credentials. This is a server configuration issue.
    if not meaningful:
        return ProviderNotConfiguredError("all")

    # A single configured provider failed while the others were absent:
    # preserve the existing Gemini-only error mapping exactly.
    if len(meaningful) == 1:
        return meaningful[0][1]

    if any(error.retryable for _, error in meaningful):
        return unavailable_error()

    if any(error.code == "ai_configuration_error" for _, error in meaningful):
        return configuration_error()

    return request_error()


async def generate_with_fallback(request: AIRequest) -> str:
    """Generate a reply, advancing through providers only on failure."""

    failures: list[tuple[str, AIServiceError]] = []

    for index, (name, module) in enumerate(_PROVIDER_MODULES):
        try:
            answer = await module.generate(request)
        except ProviderNotConfiguredError as error:
            failures.append((name, error))
            logger.info(
                "AI provider %s is not configured; skipping.",
                name,
            )
            continue
        except AIServiceError as error:
            failures.append((name, error))
            logger.warning(
                "AI provider %s failed (code=%s, status=%s, retryable=%s).",
                name,
                error.code,
                error.status_code,
                error.retryable,
            )
            continue
        except Exception as error:
            # Never log provider exception text: SDK errors can echo request
            # details. The type and a generic code are enough for diagnosis.
            failures.append((
                name,
                AIServiceError(
                    status_code=502,
                    code="ai_error",
                    message=GENERIC_REQUEST_MESSAGE,
                    retryable=False,
                ),
            ))
            logger.error(
                "AI provider %s failed unexpectedly (%s).",
                name,
                type(error).__name__,
            )
            continue

        if index == 0:
            logger.info("AI provider %s succeeded.", name)
        else:
            logger.info(
                "AI fallback provider %s succeeded after %d provider "
                "failure(s).",
                name,
                len(failures),
            )

        return answer

    logger.error(
        "All AI providers failed (%s).",
        ", ".join(f"{name}:{error.code}" for name, error in failures),
    )

    raise _final_error(failures)
