from fastapi import HTTPException

from backend.bible_api import extract_simple_verse_numbers, fetch_bible_chapter
from backend.bible_ids import DEFAULT_TRANSLATION


async def validate_note_reference(
    book_id: str,
    chapter_number: int,
    verse_number: int | None = None,
    translation_code: str = DEFAULT_TRANSLATION,
):
    """Verify that the Bible chapter and optional verse exist."""

    data = await fetch_bible_chapter(
        translation_code,
        book_id.upper(),
        chapter_number,
        simple=True,
    )

    valid_verses = extract_simple_verse_numbers(data)

    if not valid_verses:
        raise HTTPException(
            status_code=404,
            detail="Bible chapter not found.",
        )

    if (
        verse_number is not None
        and verse_number not in valid_verses
    ):
        raise HTTPException(
            status_code=404,
            detail="Bible verse not found.",
        )
