
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit


router = APIRouter()


@router.get("/")
def list_conversations(
    limit: int = Query(
        default=50,
        ge=1,
        le=200
    ),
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
                    created_at,
                    updated_at
                FROM ai_conversations
                WHERE guest_session_id = :guest_id
                ORDER BY updated_at DESC, id DESC
                LIMIT :limit
            """),
            {
                "guest_id": guest_id,
                "limit": limit
            }
        )

        conversations = [
            dict(row)
            for row in result.mappings().all()
        ]

        return {
            "status": "success",
            "total": len(conversations),
            "conversations": conversations
        }

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve conversations."
        )
