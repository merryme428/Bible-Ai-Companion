"""Turn a chat message into the Scripture context sent to the AI providers."""

from __future__ import annotations

import asyncio
import logging

from fastapi import HTTPException

from backend.bible_ids import DEFAULT_TRANSLATION, normalize_translation_code
from backend.scripture.references import (
    BibleReference,
    detect_references,
    looks_like_followup,
    references_from_contexts,
    resolve_relative_references,
)
from backend.scripture.retrieval import build_reference_context


logger = logging.getLogger("sheeps.scripture")

MAX_CONTEXTS_PER_REPLY = 3
MAX_SCRIPTURE_CHARS = 24000
REFERENCE_FETCH_TIMEOUT_SECONDS = 6.0


def _context_ranges(context: dict) -> tuple[tuple[int, int], ...]:
    ranges = []

    for value in context.get("verse_ranges") or []:
        try:
            start, end = int(value[0]), int(value[1])
        except (TypeError, ValueError, IndexError):
            continue

        if start < 1:
            continue

        if end < start:
            start, end = end, start

        ranges.append((start, end))

    return tuple(ranges)


def _context_translation_id(context: dict) -> str:
    translation_id = context.get("translation_id")

    if translation_id:
        return str(translation_id)

    label = str(context.get("translation") or "").upper()

    if label in {"KJV", "KJAV", "ENG_KJV", ""}:
        return DEFAULT_TRANSLATION

    return str(context.get("translation") or DEFAULT_TRANSLATION)


def _find_reusable_context(
    reference: BibleReference,
    previous_contexts: list[dict],
    translation: str = DEFAULT_TRANSLATION,
) -> dict | None:
    for context in previous_contexts:
        if not isinstance(context, dict):
            continue

        if context.get("book_id") != reference.book_id:
            continue

        if _context_translation_id(context) != translation:
            continue

        try:
            chapter = int(context.get("chapter"))
        except (TypeError, ValueError):
            continue

        if chapter != reference.chapter:
            continue

        if _context_ranges(context) == reference.verse_ranges:
            # Citations stored on the assistant message keep the verses but
            # not the pre-rendered prompt text, so rebuild it here.
            reusable = dict(context)

            if not reusable.get("scripture_text"):
                reusable["scripture_text"] = "\n".join(
                    f"{verse['number']}. {verse['text']}"
                    for verse in reusable.get("verses", [])
                )

            if not reusable["scripture_text"]:
                return None

            reusable.setdefault("reference", reference.label)
            reusable.setdefault("book_id", reference.book_id)
            reusable.setdefault("book_name", reference.book_name)
            reusable.setdefault("chapter", reference.chapter)
            reusable.setdefault("verse_ranges", context.get("verse_ranges", []))
            reusable.setdefault(
                "translation",
                "KJV" if translation == DEFAULT_TRANSLATION else translation,
            )
            reusable.setdefault("translation_id", translation)

            return reusable

    return None


async def _fetch_context(
    reference: BibleReference,
    translation: str = DEFAULT_TRANSLATION,
) -> dict | None:
    try:
        return await asyncio.wait_for(
            build_reference_context(reference, translation),
            timeout=REFERENCE_FETCH_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        logger.warning(
            "Timed out retrieving Scripture for %s.", reference.label
        )
    except HTTPException as error:
        logger.warning(
            "Could not retrieve Scripture for %s (%s).",
            reference.label,
            error.detail,
        )
    except Exception as error:
        logger.warning(
            "Could not retrieve Scripture for %s (%s).",
            reference.label,
            type(error).__name__,
        )

    return None


async def build_chat_scripture_context(
    message: str,
    previous_contexts: list[dict] | None = None,
    translation: str = DEFAULT_TRANSLATION,
) -> list[dict]:
    """Resolve the passage(s) the current chat turn should use.

    An explicit reference in the new message always wins. Otherwise a
    follow-up cue reuses or adjusts the previous passage, but only when it
    belongs to the selected translation. Unrelated new questions get no
    Scripture context, so old passages do not bias them.
    """

    previous_contexts = previous_contexts or []

    try:
        selected_translation = normalize_translation_code(translation)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))

    explicit = detect_references(message)

    if explicit:
        references = explicit
    else:
        previous_references = references_from_contexts(previous_contexts)
        references = resolve_relative_references(
            message,
            previous_references,
        )

        if not references and previous_references and looks_like_followup(
            message
        ):
            references = previous_references

    if not references:
        return []

    unique_references = []
    seen = set()

    for reference in references[:MAX_CONTEXTS_PER_REPLY]:
        key = (
            reference.book_id,
            reference.chapter,
            reference.verse_ranges,
        )

        if key in seen:
            continue

        seen.add(key)
        unique_references.append(reference)

    async def resolve(reference: BibleReference) -> dict | None:
        context = _find_reusable_context(
            reference,
            previous_contexts,
            selected_translation,
        )

        if context is not None:
            return context

        return await _fetch_context(reference, selected_translation)

    # Fetch independent passages concurrently so a turn with several
    # references does not wait for them one after another.
    resolved = await asyncio.gather(
        *(resolve(reference) for reference in unique_references)
    )

    contexts = []
    total_chars = 0

    for reference, context in zip(unique_references, resolved):
        if context is None:
            continue

        size = len(context.get("scripture_text", ""))

        # The first passage is always included so an explicit request for a
        # long chapter is still answered; later passages only fit if the
        # combined prompt stays within budget.
        if contexts and total_chars + size > MAX_SCRIPTURE_CHARS:
            logger.info(
                "Skipping %s to keep the Scripture prompt within budget.",
                reference.label,
            )
            continue

        contexts.append(context)
        total_chars += size

    return contexts


def build_citations(
    contexts: list[dict],
    validation: dict | None = None,
) -> dict | None:
    """Build the JSON stored on the assistant message for follow-ups."""

    validation = validation or {}
    passages = [
        {
            "reference": context.get("reference"),
            "book_id": context.get("book_id"),
            "book_name": context.get("book_name"),
            "chapter": context.get("chapter"),
            "verse_ranges": context.get("verse_ranges", []),
            "verses": context.get("verses", []),
            "translation": context.get("translation"),
            "translation_id": context.get("translation_id"),
            "translation_name": context.get("translation_name"),
            "translation_short_name": context.get("translation_short_name"),
            "translation_language": context.get("translation_language"),
            "translation_license_url": context.get("translation_license_url"),
            "translation_attribution": context.get("translation_attribution"),
            "attribution_required": context.get("attribution_required"),
        }
        for context in contexts
    ]

    if not passages and not validation.get("invalid_references"):
        return None

    first = contexts[0] if contexts else {}
    return {
        "translation": first.get("translation", "KJV"),
        "translation_id": first.get("translation_id", DEFAULT_TRANSLATION),
        "passages": passages,
        "validation": validation,
    }
