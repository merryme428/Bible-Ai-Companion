"""Turn a chat message into the Scripture context sent to Gemini."""

from __future__ import annotations

import asyncio
import logging

from fastapi import HTTPException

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


def _find_reusable_context(
    reference: BibleReference,
    previous_contexts: list[dict],
) -> dict | None:
    for context in previous_contexts:
        if not isinstance(context, dict):
            continue

        if context.get("book_id") != reference.book_id:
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
            reusable.setdefault("translation", "KJV")

            return reusable

    return None


async def _fetch_context(reference: BibleReference) -> dict | None:
    try:
        return await asyncio.wait_for(
            build_reference_context(reference),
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
) -> list[dict]:
    """Resolve the passage(s) the current chat turn should use.

    An explicit reference in the new message always wins. Otherwise a
    follow-up cue reuses or adjusts the previous passage. Unrelated new
    questions get no Scripture context, so old passages do not bias them.
    """

    previous_contexts = previous_contexts or []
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
        context = _find_reusable_context(reference, previous_contexts)

        if context is not None:
            return context

        return await _fetch_context(reference)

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
        }
        for context in contexts
    ]

    if not passages and not validation.get("invalid_references"):
        return None

    return {
        "translation": "KJV",
        "passages": passages,
        "validation": validation,
    }
