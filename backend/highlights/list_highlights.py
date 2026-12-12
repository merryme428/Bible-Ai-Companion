
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit


router = APIRouter()


@router.get("/")
def get_highlights(
    limit: int = Query(default=100, ge=1, le=500),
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
                    translation_code,
                    book_id,
                    chapter_number,
                    verse_number,
                    highlight_color,
                    created_at
                FROM highlights
                WHERE guest_session_id = :guest_id
                ORDER BY created_at DESC, id DESC
                LIMIT :limit OFFSET :offset
            """),
            {
                "guest_id": guest_id,
                "limit": limit,
                "offset": offset,
            }
        )

        highlights = [
            dict(row)
            for row in result.mappings().all()
        ]

        return {
            "status": "success",
            "total": len(highlights),
            "limit": limit,
            "offset": offset,
            "highlights": highlights
        }

    except SQLAlchemyError:
        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve highlights."
        )
