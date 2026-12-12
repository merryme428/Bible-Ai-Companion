
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import write_api_limit

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)


router = APIRouter()


@router.delete("/{conversation_id}/messages/{message_id}")
def delete_message(
    conversation_id: int,
    message_id: int,
    _: None = Depends(write_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        # Verify conversation ownership.
        get_owned_conversation(
            db,
            conversation_id,
            guest_id
        )

        result = db.execute(
            text("""
                DELETE FROM ai_messages
                WHERE id = :message_id
                  AND conversation_id = :conversation_id
            """),
            {
                "message_id": message_id,
                "conversation_id": conversation_id
            }
        )

        if result.rowcount == 0:
            db.rollback()

            raise HTTPException(
                status_code=404,
                detail="Message not found."
            )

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

        db.commit()

        return {
            "status": "success",
            "message": "Message deleted successfully."
        }

    except HTTPException:
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to delete message."
        )
