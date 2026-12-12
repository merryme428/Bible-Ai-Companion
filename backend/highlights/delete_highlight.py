
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.security.rate_limit_config import write_api_limit


router = APIRouter()


@router.delete("/{highlight_id}")
def delete_highlight(
    highlight_id: int,
    _: None = Depends(write_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    try:
        result = db.execute(
            text("""
                DELETE FROM highlights
                WHERE id = :highlight_id
                  AND guest_session_id = :guest_id
            """),
            {
                "highlight_id": highlight_id,
                "guest_id": guest_id
            }
        )

        db.commit()

        if result.rowcount == 0:
            raise HTTPException(
                status_code=404,
                detail="Highlight not found."
            )

        return {
            "status": "success",
            "message": "Highlight deleted successfully."
        }

    except HTTPException:
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to delete highlight."
        )
