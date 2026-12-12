
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit


router = APIRouter()


@router.get("/{note_id}")
def get_note(
    note_id: int,
    _: None = Depends(read_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        result = db.execute(
            text("""
                SELECT
                    id,
                    title,
                    content,
                    translation_code,
                    book_id,
                    chapter_number,
                    verse_number,
                    created_at,
                    updated_at
                FROM notes
                WHERE id = :note_id
                  AND guest_session_id = :guest_id
                LIMIT 1
            """),
            {
                "note_id": note_id,
                "guest_id": guest_id
            }
        )

        note = result.mappings().first()

        if not note:
            raise HTTPException(
                status_code=404,
                detail="Note not found."
            )

        return {
            "status": "success",
            "note": dict(note)
        }

    except HTTPException:
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve note."
        )
