
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.db_connection import db_session_scope

from backend.guest_sessions.guest_service import (
    get_current_guest,
    get_utc_now
)

from backend.bible_api import (
    extract_simple_verse_numbers,
    fetch_bible_chapter,
)
from backend.reading_history.schemas import ReadingRecord
from backend.security.rate_limit_config import reading_record_limit


router = APIRouter()


@router.post("/")
async def record_reading(
    request: ReadingRecord,
    http_request: Request,
    _: None = Depends(reading_record_limit),
    guest_id: int = Depends(get_current_guest),
):

    # Verify that the requested Bible chapter exists in the selected
    # translation.
    bible_data = await fetch_bible_chapter(
        request.translation_code,
        request.book_id,
        request.chapter_number,
        simple=True,
    )

    valid_verses = extract_simple_verse_numbers(bible_data)

    if not valid_verses:
        raise HTTPException(
            status_code=404,
            detail="Bible chapter not found."
        )

    if (
        request.last_verse_number is not None
        and request.last_verse_number not in valid_verses
    ):
        raise HTTPException(
            status_code=404,
            detail="The selected verse does not exist."
        )

    now = get_utc_now()

    with db_session_scope(http_request) as db:
        try:
            # Insert a new record or update an existing one.
            db.execute(
                text("""
                    INSERT INTO reading_history (
                        guest_session_id,
                        translation_code,
                        book_id,
                        chapter_number,
                        last_verse_number,
                        last_read_at
                    )
                    VALUES (
                        :guest_id,
                        :translation_code,
                        :book_id,
                        :chapter_number,
                        :last_verse_number,
                        :last_read_at
                    )
                    ON DUPLICATE KEY UPDATE
                        last_verse_number = COALESCE(
                            VALUES(last_verse_number),
                            last_verse_number
                        ),
                        last_read_at = VALUES(last_read_at)
                """),
                {
                    "guest_id": guest_id,
                    "translation_code": request.translation_code,
                    "book_id": request.book_id,
                    "chapter_number": request.chapter_number,
                    "last_verse_number": request.last_verse_number,
                    "last_read_at": now
                }
            )

            # Retrieve the record ID before committing.
            history_id = db.execute(
                text("""
                    SELECT id
                    FROM reading_history
                    WHERE guest_session_id = :guest_id
                      AND translation_code = :translation_code
                      AND book_id = :book_id
                      AND chapter_number = :chapter_number
                    LIMIT 1
                """),
                {
                    "guest_id": guest_id,
                    "translation_code": request.translation_code,
                    "book_id": request.book_id,
                    "chapter_number": request.chapter_number
                }
            ).scalar_one()

            db.commit()

            return {
                "status": "success",
                "message": "Reading history saved successfully.",
                "history_id": history_id,
                "reference": (
                    f"{request.book_id} "
                    f"{request.chapter_number}"
                ),
                "last_verse_number": request.last_verse_number,
                "last_read_at": now
            }

        except SQLAlchemyError:
            db.rollback()

            raise HTTPException(
                status_code=503,
                detail="Unable to save reading history."
            )
