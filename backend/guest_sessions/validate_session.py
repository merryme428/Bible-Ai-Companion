
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy import text
from sqlalchemy.orm import Session

from database.db_connection import get_db

from backend.guest_sessions.guest_service import (
    COOKIE_NAME,
    find_active_session,
    get_utc_now
)
from backend.security.rate_limit_config import session_read_limit


router = APIRouter()


@router.get("/session")
def validate_guest_session(
    request: Request,
    _: None = Depends(session_read_limit),
    db: Session = Depends(get_db)
):

    token = request.cookies.get(COOKIE_NAME)

    if not token:
        raise HTTPException(
            status_code=401,
            detail="No guest session found."
        )

    session = find_active_session(db, token)

    if not session:
        raise HTTPException(
            status_code=401,
            detail="Guest session is invalid or expired."
        )

    try:
        db.execute(
            text("""
                UPDATE guest_sessions
                SET last_seen_at = :now
                WHERE id = :session_id
            """),
            {
                "now": get_utc_now(),
                "session_id": session["id"]
            }
        )

        db.commit()

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to validate guest session."
        )

    return {
        "status": "active",
        "message": "Guest session is valid.",
        "guest_session_id": session["id"],
        "created_at": session["created_at"],
        "expires_at": session["expires_at"]
    }
