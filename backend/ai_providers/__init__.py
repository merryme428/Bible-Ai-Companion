"""Modular AI provider integrations with centralized fallback handling."""

from backend.ai_providers.base import AIRequest, prepare_messages
from backend.ai_providers.errors import AIServiceError, ProviderNotConfiguredError
from backend.ai_providers.fallback import generate_with_fallback

__all__ = [
    "AIRequest",
    "AIServiceError",
    "ProviderNotConfiguredError",
    "generate_with_fallback",
    "prepare_messages",
]
