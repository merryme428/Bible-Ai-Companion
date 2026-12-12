
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db

from backend.guest_sessions.guest_service import (
    get_current_guest,
    get_utc_now
)

from backend.bible_api import fetch_bible_data
from backend.reading_history.schemas import ReadingRecord
from backend.security.rate_limit_config import reading_record_limit


router = APIRouter()


@router.post("/")
async def record_reading(
    request: ReadingRecord,
    _: None = Depends(reading_record_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    # Verify that the requested Bible chapter exists.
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
