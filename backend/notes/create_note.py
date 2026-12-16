
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.db_connection import db_session_scope
from backend.guest_sessions.guest_service import get_current_guest
from backend.notes.schemas import NoteCreate
from backend.notes.note_service import validate_note_reference
from backend.security.rate_limit_config import (
    note_creation_limit
)

router = APIRouter()


@router.post("/")
async def create_note(
    request: NoteCreate,
    http_request: Request,
    _: None = Depends(note_creation_limit),
    guest_id: int = Depends(get_current_guest),
):

    if request.book_id:
        await validate_note_reference(
            request.book_id,
            request.chapter_number,
            request.verse_number,
            request.translation_code,
        )

    with db_session_scope(http_request) as db:
        try:
            result = db.execute(
                text("""
                    INSERT INTO notes (
                        guest_session_id,
                        title,
                        content,
                        translation_code,
                        book_id,
                        chapter_number,
                        verse_number
                    )
                    VALUES (
                        :guest_id,
                        :title,
                        :content,
                        :translation_code,
                        :book_id,
                        :chapter_number,
                        :verse_number
                    )
                """),
                {
                    "guest_id": guest_id,
                    "title": request.title,
                    "content": request.content,
                    "translation_code": request.translation_code,
                    "book_id": request.book_id,
                    "chapter_number": request.chapter_number,
                    "verse_number": request.verse_number
                }
            )

            note_id = result.lastrowid
            db.commit()

            return {
                "status": "success",
                "message": "Note created successfully.",
                "note_id": note_id
            }

        except SQLAlchemyError:
            db.rollback()

            raise HTTPException(
                status_code=503,
                detail="Unable to create note."
            )
