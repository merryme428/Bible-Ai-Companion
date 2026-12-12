
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.bible_api import fetch_bible_data
from backend.highlights.schemas import HighlightCreate
from backend.security.rate_limit_config import (
    highlight_creation_limit
)

router = APIRouter()


@router.post("/")
async def create_highlight(
    request: HighlightCreate,
    _: None = Depends(highlight_creation_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    # Verify the requested Bible chapter.
    endpoint = (
        f"eng_kjv/{request.book_id}/"
        f"{request.chapter_number}.simple.json"
    )

    bible_data = await fetch_bible_data(endpoint)

    chapter_content = bible_data.get(
        "chapter", {}
    ).get("content", [])

    valid_verses = {
        int(item["number"])
        for item in chapter_content
        if item.get("type") == "verse"
    }

    if request.verse_number not in valid_verses:
        raise HTTPException(
            status_code=404,
            detail="The selected Bible verse does not exist."
        )

    try:
        result = db.execute(
            text("""
                INSERT INTO highlights (
                    guest_session_id,
                    translation_code,
                    book_id,
                    chapter_number,
                    verse_number,
                    highlight_color
                )
                VALUES (
                    :guest_id,
                    :translation_code,
                    :book_id,
                    :chapter_number,
                    :verse_number,
                    :highlight_color
                )
            """),
            {
                "guest_id": guest_id,
                "translation_code": request.translation_code,
                "book_id": request.book_id,
                "chapter_number": request.chapter_number,
                "verse_number": request.verse_number,
                "highlight_color": request.highlight_color
            }
        )

        highlight_id = result.lastrowid
        db.commit()

        return {
            "status": "success",
            "message": "Bible verse highlighted successfully.",
            "highlight_id": highlight_id,
            "reference": (
                f"{request.book_id} "
                f"{request.chapter_number}:"
                f"{request.verse_number}"
            ),
            "highlight_color": request.highlight_color
        }

    except IntegrityError:
        db.rollback()

        raise HTTPException(
            status_code=409,
            detail="This verse is already highlighted."
        )

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to save highlight."
        )
