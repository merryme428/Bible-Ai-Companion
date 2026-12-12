
from fastapi import HTTPException

from backend.bible_api import fetch_bible_data


async def validate_note_reference(
    book_id: str,
    chapter_number: int,
    verse_number: int | None = None
):
    """Verify that the Bible chapter and optional verse exist."""

    endpoint = (
        f"eng_kjv/{book_id.upper()}/"
        f"{chapter_number}.simple.json"
    )

    data = await fetch_bible_data(endpoint)

    content = (
        data.get("chapter", {}).get("content", [])
    )

    valid_verses = {
        int(item["number"])
        for item in content
        if item.get("type") == "verse"
    }

    if not valid_verses:
        raise HTTPException(
            status_code=404,
            detail="Bible chapter not found."
        )

    if (
        verse_number is not None
        and verse_number not in valid_verses
    ):
        raise HTTPException(
            status_code=404,
            detail="Bible verse not found."
        )
