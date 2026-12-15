"""Provider-neutral request shape shared by every AI provider."""

from __future__ import annotations

from dataclasses import dataclass

from backend.ai_providers.errors import AIServiceError


_ALLOWED_ROLES = frozenset({"user", "assistant"})

# Provider policy refusals are answers, not technical failures. Returning a
# consistent message prevents the fallback chain from re-asking another
# provider the same disallowed question.
SAFE_REFUSAL_MESSAGE = (
    "I can't help with that request. Please ask a Bible study question."
)


@dataclass(frozen=True)
class AIRequest:
    """Everything a provider needs, built once by ``backend.ai_service``.

    The fallback service passes the exact same object to every provider, so
    the system instructions, conversation history, and retrieved Scripture
    cannot change when a fallback is used.
    """

    system_instruction: str
    messages: list[dict[str, str]]
    max_output_tokens: int
    context_label: str = "AI request"


def prepare_messages(history: list[dict]) -> list[dict[str, str]]:
    """Normalize stored chat history into provider-neutral messages.

    The conversation must end with a user turn. Invalid history is rejected
    before any provider is called, so it never triggers a fallback.
    """

    messages: list[dict[str, str]] = []

    for item in history:
        role = str(item.get("role") or "").strip().lower()
        content = str(item.get("content") or "").strip()

        if role not in _ALLOWED_ROLES or not content:
            continue

        messages.append({"role": role, "content": content})

    if not messages or messages[-1]["role"] != "user":
        raise AIServiceError(
            status_code=400,
            code="invalid_chat_history",
            message="The conversation must end with a user message.",
            retryable=False,
        )

    return messages
