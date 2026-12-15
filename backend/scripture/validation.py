"""Validate Bible references cited in a generated answer.

This is a safety net, not a second model call. Book and chapter checks are
local; verse checks run only when the chapter is already cached from retrieval,
so validation adds no extra network traffic.
"""

from __future__ import annotations

from backend.bible_ids import DEFAULT_TRANSLATION
from backend.scripture.books import BOOKS_BY_ID
from backend.scripture.references import BibleReference, detect_references
from backend.scripture.retrieval import get_cached_chapter_verses


MAX_VALIDATED_REFERENCES = 8


def validate_reference(
    reference: BibleReference,
    translation: str = DEFAULT_TRANSLATION,
) -> str | None:
    """Return a short problem description, or ``None`` when it looks valid."""

    book = BOOKS_BY_ID.get(reference.book_id)

    if book is None:
        return "unknown book"

    if not 1 <= reference.chapter <= book.chapters:
        return "chapter out of range"

    cached = get_cached_chapter_verses(
        reference.book_id,
        reference.chapter,
        translation,
    )

    if cached is None:
        return None

    valid_verses = {verse["number"] for verse in cached}

    if not valid_verses:
        return None

    for start, end in reference.verse_ranges:
        if start not in valid_verses or end not in valid_verses:
            return "verse out of range"

        if not any(start <= number <= end for number in valid_verses):
            return "verse out of range"

    return None


def validate_answer_references(
    answer: str,
    translation: str = DEFAULT_TRANSLATION,
) -> dict:
    """Check every reference the model cited in its answer."""

    invalid = []
    seen = set()

    for reference in detect_references(answer)[:MAX_VALIDATED_REFERENCES]:
        label = reference.label

        if label in seen:
            continue

        seen.add(label)

        if validate_reference(reference, translation) is not None:
            invalid.append(label)

    return {
        "invalid_references": invalid,
        "checked": len(seen),
    }


def append_validation_note(
    answer: str,
    validation: dict | None,
    translation_label: str | None = None,
) -> str:
    """Acknowledge references that could not be verified."""

    invalid = (validation or {}).get("invalid_references") or []

    if not invalid:
        return answer

    labels = ", ".join(invalid[:5])
    source = (
        f"the {translation_label} text"
        if translation_label
        else "the selected Bible text"
    )

    return answer.rstrip() + (
        "\n\n> Note: I could not verify the following reference(s) in the "
        f"{source}: {labels}. Please check them directly in Scripture."
    )
