
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit


router = APIRouter()


@router.get("/")
def list_notes(
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=10000),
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
                WHERE guest_session_id = :guest_id
                ORDER BY updated_at DESC, id DESC
                LIMIT :limit OFFSET :offset
            """),
            {
                "guest_id": guest_id,
                "limit": limit,
                "offset": offset,
            }
        )

        notes = [
            dict(row)
            for row in result.mappings().all()
        ]

        return {
            "status": "success",
            "total": len(notes),
            "limit": limit,
            "offset": offset,
            "notes": notes
        }

    except SQLAlchemyError:
        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve notes."
        )
