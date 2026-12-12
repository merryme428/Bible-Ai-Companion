
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session


def get_owned_conversation(
    db: Session,
    conversation_id: int,
    guest_id: int
):
    """Retrieve a conversation only if it belongs to the guest."""

    result = db.execute(
        text("""
            SELECT
                id,
                guest_session_id,
                title,
                created_at,
                updated_at
            FROM ai_conversations
            WHERE id = :conversation_id
              AND guest_session_id = :guest_id
            LIMIT 1
        """),
        {
            "conversation_id": conversation_id,
            "guest_id": guest_id
        }
    )

    conversation = result.mappings().first()

    if not conversation:
        raise HTTPException(
            status_code=404,
            detail="Conversation not found."
        )

    return dict(conversation)
