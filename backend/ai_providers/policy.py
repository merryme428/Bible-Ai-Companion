"""Shared retry policy for the primary (Gemini) provider.

When no fallback provider is configured, Gemini keeps its bounded retries on
transient errors. When Groq, OpenRouter, or NVIDIA NIM is available, Gemini
uses a single attempt so a clearly unavailable provider hands off quickly
instead of delaying the fallback. These constants are re-exported from
``backend.ai_service`` so existing tests and imports keep working.
"""

from __future__ import annotations

import random


# Controlled retry policy for transient upstream errors (e.g. HTTP 503).
AI_MAX_ATTEMPTS = 3
AI_RETRY_BASE_DELAY_SECONDS = 0.75
AI_RETRY_MAX_DELAY_SECONDS = 4.0

RETRYABLE_STATUS_CODES = frozenset({500, 502, 503, 504})


def backoff_delay(attempt_index: int) -> float:
    """Return exponential backoff with equal jitter for a 0-based retry index."""

    base = min(
        AI_RETRY_MAX_DELAY_SECONDS,
        AI_RETRY_BASE_DELAY_SECONDS * (2 ** attempt_index),
    )
    return base * (0.5 + random.random() * 0.5)
