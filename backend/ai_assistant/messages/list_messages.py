
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)

from backend.ai_assistant.messages.message_service import (
    decode_citations
)


router = APIRouter()


@router.get("/{conversation_id}/messages")
def list_messages(
    conversation_id: int,
    limit: int = Query(
        default=100,
        ge=1,
        le=200
    ),
    _: None = Depends(read_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        # Make sure this conversation belongs to the guest.
        get_owned_conversation(
            db,
            conversation_id,
            guest_id
        )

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
                ORDER BY id DESC
                LIMIT :limit
            """),
            {
                "conversation_id": conversation_id,
                "limit": limit
            }
        )

        messages = []

        # Fetch the newest messages, then return them in chronological order.
        for row in reversed(result.mappings().all()):
            message = dict(row)

            message["citations"] = decode_citations(
                message["citations"]
            )

            messages.append(message)

        return {
            "status": "success",
            "total": len(messages),
            "messages": messages
        }

    except HTTPException:
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve messages."
        )
