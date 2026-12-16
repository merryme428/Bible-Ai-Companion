
import hashlib

from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import db_session_scope
from backend import settings


# ==========================================
# SESSION CONFIGURATION
# ==========================================

COOKIE_NAME = settings.COOKIE_NAME

SESSION_LIFETIME = timedelta(days=settings.SESSION_LIFETIME_DAYS)
SESSION_MAX_AGE = int(SESSION_LIFETIME.total_seconds())

COOKIE_SECURE = settings.COOKIE_SECURE
COOKIE_SAMESITE = settings.COOKIE_SAMESITE


# ==========================================
# SHARED HELPER FUNCTIONS
# ==========================================

def get_utc_now():
    """Get current UTC time for MariaDB DATETIME."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def hash_token(token: str) -> str:
    """Convert raw session token into SHA-256 hash."""
    return hashlib.sha256(
        token.encode("utf-8")
    ).hexdigest()


def find_active_session(db: Session, token: str):
    """Find an active, non-expired guest session."""

    result = db.execute(
        text("""
            SELECT id, created_at, last_seen_at, expires_at
            FROM guest_sessions
            WHERE token_hash = :token_hash
              AND revoked_at IS NULL
              AND expires_at > :now
            LIMIT 1
        """),
        {
            "token_hash": hash_token(token),
            "now": get_utc_now()
        }
    )

    return result.mappings().first()


def set_session_cookie(response, token: str):
    """Set the anonymous session cookie."""

    response.set_cookie(
        key=COOKIE_NAME,
        value=token,
        max_age=SESSION_MAX_AGE,
        httponly=True,
        secure=COOKIE_SECURE,
        samesite=COOKIE_SAMESITE,
        path="/"
    )


# ==========================================
# REUSABLE GUEST VALIDATION
# ==========================================

def get_current_guest(request: Request):
    """Validate guest cookie using a short-lived DB session and return guest ID."""

    token = request.cookies.get(COOKIE_NAME)

    if not token:
        raise HTTPException(
            status_code=401,
            detail="Guest session required."
        )

    with db_session_scope(request) as db:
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

        return session["id"]
