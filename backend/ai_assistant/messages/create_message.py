
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest

from backend.ai_service import create_ai_chat_reply
from backend.ai_assistant.schemas import UserMessageCreate

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)
from backend.ai_assistant.messages.message_service import (
    get_conversation_history,
    get_message,
    save_assistant_message
)
from backend.security.rate_limit_config import (
    ai_question_limit,
    user_message_creation_limit
)


router = APIRouter()


@router.post("/{conversation_id}/messages", status_code=201)
async def create_message(
    conversation_id: int,
    request: UserMessageCreate,
    _: None = Depends(user_message_creation_limit),
    _ai: None = Depends(ai_question_limit),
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

        # Save the user's message.
        result = db.execute(
            text("""
                INSERT INTO ai_messages (
                    conversation_id,
                    role,
                    content
                )
                VALUES (
                    :conversation_id,
                    'user',
                    :content
                )
            """),
            {
                "conversation_id": conversation_id,
                "content": request.content
            }
        )

        message_id = result.lastrowid

        # Update conversation activity.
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

        user_message = get_message(
            db,
            conversation_id,
            message_id
        )

        # The new user message is part of the history now.
        history = get_conversation_history(
            db,
            conversation_id
        )

        reply_text = await create_ai_chat_reply(history)

        assistant_id = save_assistant_message(
            db,
            conversation_id,
            guest_id,
            reply_text
        )

        assistant_message = get_message(
            db,
            conversation_id,
            assistant_id
        )

        db.commit()

        return {
            "status": "success",
            "message": "Message sent and AI reply generated.",
            "data": dict(user_message),
            "assistant_message": dict(assistant_message)
        }

    except HTTPException:
        db.rollback()
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to save message."
        )
