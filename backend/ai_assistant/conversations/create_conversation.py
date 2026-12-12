
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db

from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import (
    conversation_creation_limit
)
from backend.ai_assistant.schemas import ConversationCreate
from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)


router = APIRouter()


@router.post("/", status_code=201)
def create_conversation(
    request: ConversationCreate,
    _: None = Depends(conversation_creation_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        result = db.execute(
            text("""
                INSERT INTO ai_conversations (
                    guest_session_id,
                    title
                )
                VALUES (
                    :guest_id,
                    :title
                )
            """),
            {
                "guest_id": guest_id,
                "title": request.title
            }
        )

        conversation_id = result.lastrowid

        conversation = get_owned_conversation(
            db,
            conversation_id,
            guest_id
        )

        db.commit()

        return {
            "status": "success",
            "message": "Conversation created successfully.",
            "conversation": conversation
        }

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to create conversation."
        )
