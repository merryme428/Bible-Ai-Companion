
import logging

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest

from backend.ai_service import create_ai_chat_reply
from backend.ai_assistant.schemas import UserMessageCreate

from backend.scripture.context import (
    build_chat_scripture_context,
    build_citations,
)
from backend.scripture.validation import (
    append_validation_note,
    validate_answer_references,
)

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)
from backend.ai_assistant.messages.message_service import (
    decode_citations,
    get_conversation_history,
    get_last_scripture_citations,
    get_message,
    save_assistant_message
)
from backend.security.rate_limit_config import (
    ai_question_limit,
    user_message_creation_limit
)


logger = logging.getLogger("sheeps.ai")

router = APIRouter()

AI_FALLBACK_REPLY = (
    "I'm sorry - I couldn't finish that response just now. "
    "Your message was saved. Please try again in a moment."
)


@router.post("/{conversation_id}/messages", status_code=201)
async def create_message(
    conversation_id: int,
    request: UserMessageCreate,
    _: None = Depends(user_message_creation_limit),
    _ai: None = Depends(ai_question_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    # Persist the user's message before calling the AI. If Gemini or the
    # Bible API fails, the message the user typed is not rolled back.
    try:
        get_owned_conversation(
            db,
            conversation_id,
            guest_id
        )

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

    except HTTPException:
        db.rollback()
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to save message."
        )

    scripture_contexts = []
    validation = {}
    citations = None
    degraded = False

    try:
        previous = get_last_scripture_citations(
            db,
            conversation_id
        )
        previous_passages = (
            previous.get("passages", [])
            if isinstance(previous, dict)
            else []
        )

        scripture_contexts = await build_chat_scripture_context(
            request.content,
            previous_passages
        )

        reply_text = await create_ai_chat_reply(
            history,
            scripture_contexts
        )

        validation = validate_answer_references(reply_text)
        reply_text = append_validation_note(reply_text, validation)
        citations = build_citations(scripture_contexts, validation)

    except Exception as error:
        # The user message is already committed. Keep the conversation
        # consistent with a short fallback reply instead of returning an
        # error that would make the browser restore and duplicate the draft.
        db.rollback()

        logger.error(
            "AI reply generation failed (%s)",
            type(error).__name__,
        )
        logger.debug(
            "AI reply generation failure detail",
            exc_info=True,
        )

        reply_text = AI_FALLBACK_REPLY
        scripture_contexts = []
        validation = {}
        citations = None
        degraded = True

    try:
        assistant_id = save_assistant_message(
            db,
            conversation_id,
            guest_id,
            reply_text,
            citations
        )

        assistant_message = dict(
            get_message(
                db,
                conversation_id,
                assistant_id
            )
        )
        assistant_message["citations"] = decode_citations(
            assistant_message.get("citations")
        )

        db.commit()

    except HTTPException:
        db.rollback()
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to save message."
        )

    return {
        "status": "degraded" if degraded else "success",
        "message": (
            "Your message was saved, but the AI reply could not be generated."
            if degraded
            else "Message sent and AI reply generated."
        ),
        "data": dict(user_message),
        "assistant_message": assistant_message,
        "scripture": scripture_contexts,
    }
