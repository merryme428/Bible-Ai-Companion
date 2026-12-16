
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from database.db_connection import db_session_scope
from backend.guest_sessions.guest_service import get_current_guest
from backend.bible_api import (
    extract_simple_verse_numbers,
    fetch_bible_chapter,
)
from backend.highlights.schemas import HighlightCreate
from backend.security.rate_limit_config import (
    highlight_creation_limit
)

router = APIRouter()


@router.post("/")
async def create_highlight(
    request: HighlightCreate,
    http_request: Request,
    _: None = Depends(highlight_creation_limit),
    guest_id: int = Depends(get_current_guest),
):

    # Verify the requested Bible chapter in the selected translation.
    bible_data = await fetch_bible_chapter(
        request.translation_code,
        request.book_id,
        request.chapter_number,
        simple=True,
    )

    valid_verses = extract_simple_verse_numbers(bible_data)

    if request.verse_number not in valid_verses:
        raise HTTPException(
            status_code=404,
            detail="The selected Bible verse does not exist."
        )

    with db_session_scope(http_request) as db:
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
