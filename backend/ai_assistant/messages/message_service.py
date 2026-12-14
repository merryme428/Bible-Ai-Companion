import json

from sqlalchemy import text
from sqlalchemy.orm import Session

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)


# Keep the prompt small enough for the model and for request latency.
MAX_HISTORY_MESSAGES = 10
MAX_HISTORY_CONTENT_LENGTH = 4000


def decode_citations(value):
    """Convert stored JSON citation text into Python data."""

    if value is None:
        return None

    try:
        return json.loads(value)

    except (json.JSONDecodeError, TypeError, UnicodeDecodeError):
        return value


def get_message(
    db: Session,
    conversation_id: int,
    message_id: int
):
    """Return one message that belongs to the given conversation."""

    result = db.execute(
        text("""
            SELECT
                id,
                conversation_id,
                role,
                content,
                citations,
                created_at
            FROM ai_messages
            WHERE id = :message_id
              AND conversation_id = :conversation_id
            LIMIT 1
        """),
        {
            "message_id": message_id,
            "conversation_id": conversation_id
        }
    )

    return result.mappings().first()


def get_following_message(
    db: Session,
    conversation_id: int,
    user_message_id: int,
):
    """Return the message immediately following ``user_message_id``, if any."""

    result = db.execute(
        text("""
            SELECT
                id,
                conversation_id,
                role,
                content,
                citations,
                created_at
            FROM ai_messages
            WHERE conversation_id = :conversation_id
              AND id > :user_message_id
            ORDER BY id ASC
            LIMIT 1
        """),
        {
            "conversation_id": conversation_id,
            "user_message_id": user_message_id
        }
    )

    return result.mappings().first()


def get_conversation_history(
    db: Session,
    conversation_id: int,
    limit: int = MAX_HISTORY_MESSAGES
):
    """Return recent messages, oldest first, for AI context."""

    result = db.execute(
        text("""
            SELECT role, content
            FROM ai_messages
            WHERE conversation_id = :conversation_id
            ORDER BY id DESC
            LIMIT :limit
        """),
        {
            "conversation_id": conversation_id,
            "limit": limit
        }
    )

    history = []

    for row in reversed(result.mappings().all()):
        content = (row["content"] or "").strip()

        if not content:
            continue

        # Gemini conversations must start with a user turn. Trimming the
        # oldest messages can leave an assistant message at the front.
        if not history and row["role"] != "user":
            continue

        history.append({
            "role": row["role"],
            "content": content[:MAX_HISTORY_CONTENT_LENGTH]
        })

    # Gemini expects user/model turns. If a rare failure left two messages
    # with the same role in a row, fold them together.
    merged = []

    for item in history:
        if merged and merged[-1]["role"] == item["role"]:
            merged[-1]["content"] += "\n\n" + item["content"]
        else:
            merged.append(dict(item))

    return merged


def get_last_scripture_citations(
    db: Session,
    conversation_id: int,
):
    """Return citations from the latest assistant turn, if any.

    Only the immediately preceding assistant message counts. Looking further
    back would make an unrelated question reuse a much older passage.
    """

    result = db.execute(
        text("""
            SELECT citations
            FROM ai_messages
            WHERE conversation_id = :conversation_id
              AND role = 'assistant'
            ORDER BY id DESC
            LIMIT 1
        """),
        {
            "conversation_id": conversation_id
        }
    )

    row = result.mappings().first()

    if row is None:
        return None

    value = decode_citations(row["citations"])

    if not isinstance(value, dict):
        return None

    return value


def save_assistant_message(
    db: Session,
    conversation_id: int,
    guest_id: int,
    content: str,
    citations=None
):
    """
    Save an AI assistant response to an existing guest conversation.

    The caller is responsible for committing or rolling back
    the database transaction.
    """

    # Validate the message content.
    if not isinstance(content, str) or not content.strip():
        raise ValueError("Assistant message cannot be empty.")

    # Verify that this conversation belongs to the current guest.
    # The helper raises HTTPException if the conversation is not owned
    # by this guest or does not exist.
    get_owned_conversation(
        db,
        conversation_id,
        guest_id
    )

    # Convert citations into JSON text for database storage.
    citations_json = None

    if citations is not None:
        try:
            citations_json = json.dumps(
                citations,
                ensure_ascii=False,
                allow_nan=False
            )

        except (TypeError, ValueError) as error:
            raise ValueError(
                "Citations must contain valid JSON-compatible data."
            ) from error

    # Insert the assistant message.
    result = db.execute(
        text("""
            INSERT INTO ai_messages (
                conversation_id,
                role,
                content,
                citations
            )
            VALUES (
                :conversation_id,
                'assistant',
                :content,
                :citations
            )
        """),
        {
            "conversation_id": conversation_id,
            "content": content.strip(),
            "citations": citations_json
        }
    )

    # Update conversation activity.
    # Include guest_id as an additional ownership condition.
    db.execute(
        text("""
            UPDATE ai_conversations
            SET updated_at = CURRENT_TIMESTAMP
            WHERE id = :conversation_id
              AND guest_session_id = :guest_id
        """),
        {
            "conversation_id": conversation_id,
            "guest_id": guest_id
        }
    )

    # The calling AI service must commit the transaction.
    return result.lastrowid