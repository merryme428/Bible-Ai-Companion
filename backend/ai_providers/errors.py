"""Structured AI provider errors that are safe to return to API clients.

Provider SDK exceptions are never exposed to users or logged verbatim. The
fallback service maps every provider failure onto one of these errors, which
carry only a stable code, a generic message, and retryability metadata.
"""

from __future__ import annotations

from fastapi import HTTPException


GENERIC_UNAVAILABLE_MESSAGE = (
    "Sheep's AI is temporarily unavailable right now. "
    "Please try again in a moment."
)

GENERIC_TIMEOUT_MESSAGE = (
    "The AI service timed out. Please try again in a moment."
)

GENERIC_RATE_LIMITED_MESSAGE = (
    "The AI service is busy right now. "
    "Please wait a moment and try again."
)

GENERIC_CONFIGURATION_MESSAGE = (
    "The AI service could not process the request due to a "
    "server configuration error."
)

GENERIC_REQUEST_MESSAGE = "The AI service could not complete your request."

GENERIC_EMPTY_RESPONSE_MESSAGE = (
    "The AI service returned an empty answer. Please try again."
)

NOT_CONFIGURED_MESSAGE = (
    "Sheep's AI is not configured right now. Please try again later."
)


class AIServiceError(HTTPException):
    """Structured HTTPException carrying retryability and error code metadata."""

    def __init__(
        self,
        *,
        status_code: int,
        code: str,
        message: str,
        retryable: bool,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.code = code
        self.message = message
        self.retryable = retryable
        super().__init__(
            status_code=status_code,
            detail={
                "code": code,
                "message": message,
                "retryable": retryable,
            },
            headers=headers,
        )


class ProviderNotConfiguredError(AIServiceError):
    """A provider is missing its API key or SDK and was skipped."""

    def __init__(self, provider: str) -> None:
        self.provider = provider
        super().__init__(
            status_code=503,
            code="ai_not_configured",
            message=NOT_CONFIGURED_MESSAGE,
            retryable=False,
        )


def timeout_error() -> AIServiceError:
    return AIServiceError(
        status_code=504,
        code="ai_timeout",
        message=GENERIC_TIMEOUT_MESSAGE,
        retryable=True,
        headers={"Retry-After": "5"},
    )


def unavailable_error() -> AIServiceError:
    return AIServiceError(
        status_code=503,
        code="ai_temporarily_unavailable",
        message=GENERIC_UNAVAILABLE_MESSAGE,
        retryable=True,
        headers={"Retry-After": "5"},
    )


def rate_limited_error() -> AIServiceError:
    return AIServiceError(
        status_code=503,
        code="ai_rate_limited",
        message=GENERIC_RATE_LIMITED_MESSAGE,
        retryable=True,
        headers={"Retry-After": "10"},
    )


def configuration_error() -> AIServiceError:
    return AIServiceError(
        status_code=502,
        code="ai_configuration_error",
        message=GENERIC_CONFIGURATION_MESSAGE,
        retryable=False,
    )


def request_error() -> AIServiceError:
    return AIServiceError(
        status_code=502,
        code="ai_request_error",
        message=GENERIC_REQUEST_MESSAGE,
        retryable=False,
    )


def empty_response_error() -> AIServiceError:
    return AIServiceError(
        status_code=502,
        code="ai_empty_response",
        message=GENERIC_EMPTY_RESPONSE_MESSAGE,
        retryable=True,
    )


def error_for_status(status_code: int) -> AIServiceError:
    """Map an upstream HTTP status onto a safe, structured service error."""

    if status_code == 408 or status_code == 504:
        return timeout_error()

    if status_code == 429:
        return rate_limited_error()

    if status_code in {401, 403, 404}:
        # 404 is commonly "model not found or unavailable" at these
        # providers, which is a configuration problem rather than a user
        # request problem. The fallback chain can still recover.
        return configuration_error()

    if status_code in {500, 502, 503}:
        return unavailable_error()

    return request_error()
