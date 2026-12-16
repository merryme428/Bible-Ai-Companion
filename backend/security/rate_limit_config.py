"""Shared rate limiter instances.

Values come from :mod:`backend.settings` so they can be tuned per
environment without touching code.
"""

from backend import settings
from backend.security.rate_limiter import build_rate_limiter


# ==========================================
# GUEST SESSION
# ==========================================

guest_session_creation_limit = build_rate_limiter(
    "guest_session_create",
    settings.RATE_LIMIT_GUEST_SESSION_PER_MIN,
    60,
)

session_read_limit = build_rate_limiter(
    "guest_session_read",
    settings.RATE_LIMIT_SESSION_READ_PER_MIN,
    60,
)


# ==========================================
# AI ASSISTANT
# ==========================================

ai_question_limit = build_rate_limiter(
    "ai_question",
    settings.RATE_LIMIT_AI_PER_MIN,
    60,
    strict_fallback=True,
)

ai_preview_limit = build_rate_limiter(
    "ai_preview",
    settings.RATE_LIMIT_AI_PREVIEW_PER_MIN,
    60,
    strict_fallback=True,
)


# ==========================================
# BIBLE PROXY
# ==========================================

bible_request_limit = build_rate_limiter(
    "bible_request",
    settings.RATE_LIMIT_BIBLE_PER_MIN,
    60,
)


# ==========================================
# DAILY DEVOTIONAL
# ==========================================

devotional_read_limit = build_rate_limiter(
    "devotional_read",
    settings.RATE_LIMIT_DEVOTIONAL_PER_MIN,
    60,
)


# ==========================================
# READ ENDPOINTS
# ==========================================

read_api_limit = build_rate_limiter(
    "read_api",
    settings.RATE_LIMIT_READ_PER_MIN,
    60,
)

write_api_limit = build_rate_limiter(
    "write_api",
    settings.RATE_LIMIT_WRITE_PER_MIN,
    60,
)


# ==========================================
# HEALTH ENDPOINTS
# ==========================================

health_limit = build_rate_limiter(
    "health",
    settings.RATE_LIMIT_HEALTH_PER_MIN,
    60,
)


# ==========================================
# WRITE ENDPOINTS
# ==========================================

bookmark_creation_limit = build_rate_limiter(
    "bookmark_create",
    settings.RATE_LIMIT_BOOKMARK_PER_MIN,
    60,
)

highlight_creation_limit = build_rate_limiter(
    "highlight_create",
    settings.RATE_LIMIT_HIGHLIGHT_PER_MIN,
    60,
)

note_creation_limit = build_rate_limiter(
    "note_create",
    settings.RATE_LIMIT_NOTE_PER_MIN,
    60,
)

reading_record_limit = build_rate_limiter(
    "reading_record",
    settings.RATE_LIMIT_READING_RECORD_PER_MIN,
    60,
)

preferences_update_limit = build_rate_limiter(
    "preferences_update",
    settings.RATE_LIMIT_PREFERENCES_UPDATE_PER_MIN,
    60,
)


# ==========================================
# AI CONVERSATION CREATION
# ==========================================

conversation_creation_limit = build_rate_limiter(
    "ai_conversation_create",
    settings.RATE_LIMIT_AI_CONVERSATION_PER_MIN,
    60,
    strict_fallback=True,
)


# ==========================================
# USER MESSAGE CREATION
# ==========================================

user_message_creation_limit = build_rate_limiter(
    "ai_message_create",
    settings.RATE_LIMIT_AI_MESSAGE_PER_MIN,
    60,
    strict_fallback=True,
)