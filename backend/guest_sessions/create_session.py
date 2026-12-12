
import secrets

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db

from backend.guest_sessions.guest_service import (
    SESSION_LIFETIME,
    COOKIE_NAME,
    get_utc_now,
    hash_token,
    find_active_session,
    set_session_cookie
)
from backend.security.rate_limit_config import (
    guest_session_creation_limit
)


router = APIRouter()


@router.post("/session")
def create_guest_session(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
    _: None = Depends(guest_session_creation_limit)
):
    
    now = get_utc_now()

    # Check whether the visitor already has an active session.
    existing_token = request.cookies.get(COOKIE_NAME)

    if existing_token:
        existing_session = find_active_session(
            db,
            existing_token
        )

        if existing_session:
            try:
                db.execute(
                    text("""
                        UPDATE guest_sessions
                        SET last_seen_at = :now
                        WHERE id = :session_id
                    """),
                    {
                        "now": now,
                        "session_id": existing_session["id"]
                    }
                )

                db.commit()

            except SQLAlchemyError:
                db.rollback()

                raise HTTPException(
                    status_code=503,
                    detail="Unable to update guest session."
                )

            return {
                "status": "active",
                "message": "Existing guest session is active.",
                "guest_session_id": existing_session["id"],
                "created_at": existing_session["created_at"],
                "expires_at": existing_session["expires_at"]
            }

    # Generate a secure random session token.
    token = secrets.token_urlsafe(32)

    # Store only the token hash.
    token_hash = hash_token(token)

    expires_at = now + SESSION_LIFETIME

    try:
        result = db.execute(
            text("""
                INSERT INTO guest_sessions (
                    token_hash,
                    created_at,
                    last_seen_at,
                    expires_at
                )
                VALUES (
                    :token_hash,
                    :created_at,
                    :last_seen_at,
                    :expires_at
                )
            """),
            {
                "token_hash": token_hash,
                "created_at": now,
                "last_seen_at": now,
                "expires_at": expires_at
            }
        )

        session_id = result.lastrowid
        db.commit()

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to create guest session."
        )

    set_session_cookie(response, token)

    return {
        "status": "created",
        "message": "Guest session created successfully.",
        "guest_session_id": session_id,
        "expires_at": expires_at
    }
