
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db

from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import read_api_limit

from backend.guest_preferences.preferences_service import (
    get_or_create_preferences
)


router = APIRouter()


@router.get("/")
def get_preferences(
    _: None = Depends(read_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        preferences = get_or_create_preferences(
            db,
            guest_id
        )

        db.commit()

        return {
            "status": "success",
            "preferences": preferences
        }

    except (SQLAlchemyError, RuntimeError):
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to retrieve guest preferences."
        )
