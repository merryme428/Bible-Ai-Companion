
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit

from backend.ai_assistant.conversations.conversation_service import (
    get_owned_conversation
)


router = APIRouter()


@router.get("/{conversation_id}")
def get_conversation(
    conversation_id: int,
    _: None = Depends(read_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        conversation = get_owned_conversation(
            db,
            conversation_id,
            guest_id
        )

        return {
            "status": "success",
            "conversation": conversation
        }

    except HTTPException:
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve conversation."
        )
