
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from database.db_connection import get_db
from backend.guest_sessions.guest_service import get_current_guest
from backend.notes.schemas import NoteUpdate
from backend.notes.note_service import validate_note_reference
from backend.security.rate_limit_config import write_api_limit


router = APIRouter()


@router.put("/{note_id}")
async def update_note(
    note_id: int,
    request: NoteUpdate,
    _: None = Depends(write_api_limit),
    guest_id: int = Depends(get_current_guest),
    db: Session = Depends(get_db)
):

    if request.book_id:
        await validate_note_reference(
            request.book_id,
            request.chapter_number,
            request.verse_number,
            request.translation_code,
        )

    try:
        result = db.execute(
            text("""
                UPDATE notes
                SET
                    title = :title,
                    content = :content,
                    translation_code = :translation_code,
                    book_id = :book_id,
                    chapter_number = :chapter_number,
                    verse_number = :verse_number
                WHERE id = :note_id
                  AND guest_session_id = :guest_id
            """),
            {
                "note_id": note_id,
                "guest_id": guest_id,
                "title": request.title,
                "content": request.content,
                "translation_code": request.translation_code,
                "book_id": request.book_id,
                "chapter_number": request.chapter_number,
                "verse_number": request.verse_number
            }
        )

        if result.rowcount == 0:
            exists = db.execute(
                text("""
                    SELECT id
                    FROM notes
                    WHERE id = :note_id
                      AND guest_session_id = :guest_id
                    LIMIT 1
                """),
                {
                    "note_id": note_id,
                    "guest_id": guest_id
                }
            ).first()

            if not exists:
                raise HTTPException(
                    status_code=404,
                    detail="Note not found."
                )

        db.commit()

        return {
            "status": "success",
            "message": "Note updated successfully.",
            "note_id": note_id
        }

    except HTTPException:
        db.rollback()
        raise

    except SQLAlchemyError:
        db.rollback()

        raise HTTPException(
            status_code=503,
            detail="Unable to update note."
        )
