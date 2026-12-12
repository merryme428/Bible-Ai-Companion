
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit


router = APIRouter()


@router.get("/{history_id}")
def get_reading_history(
    history_id: int,
    _: None = Depends(read_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        result = db.execute(
            text("""
                SELECT
                    id,
                    translation_code,
                    book_id,
                    chapter_number,
                    last_verse_number,
                    last_read_at
                FROM reading_history
                WHERE id = :history_id
                  AND guest_session_id = :guest_id
                LIMIT 1
            """),
            {
                "history_id": history_id,
                "guest_id": guest_id
            }
        )

        history = result.mappings().first()

        if not history:
            raise HTTPException(
                status_code=404,
                detail="Reading history record not found."
            )

        return {
            "status": "success",
            "reading_history": dict(history)
        }

    except HTTPException:
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve reading history."
        )
