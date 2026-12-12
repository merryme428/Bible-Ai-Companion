
from fastapi import APIRouter, Depends, Request, Response, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db

from backend.guest_sessions.guest_service import (
    COOKIE_NAME,
    COOKIE_SECURE,
    COOKIE_SAMESITE,
    hash_token,
    get_utc_now
)
from backend.security.rate_limit_config import session_read_limit


router = APIRouter()


@router.delete("/session")
def end_guest_session(
    request: Request,
    response: Response,
    _: None = Depends(session_read_limit),
    db: Session = Depends(get_db)
):

    token = request.cookies.get(COOKIE_NAME)

    if token:
        try:
            db.execute(
                text("""
                    UPDATE guest_sessions
                    SET revoked_at = :now,
                        last_seen_at = :now
                    WHERE token_hash = :token_hash
                      AND revoked_at IS NULL
                """),
                {
                    "now": get_utc_now(),
                    "token_hash": hash_token(token)
                }
            )

            db.commit()

        except SQLAlchemyError:
            db.rollback()

            raise HTTPException(
                status_code=503,
                detail="Unable to end guest session."
            )

    response.delete_cookie(
        key=COOKIE_NAME,
        path="/",
        httponly=True,
        secure=COOKIE_SECURE,
        samesite=COOKIE_SAMESITE
    )

    return {
        "status": "ended",
        "message": "Guest session ended."
    }
