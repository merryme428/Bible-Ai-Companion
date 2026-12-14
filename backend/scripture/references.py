"""Deterministic Bible reference detection.

Bible references are a closed format: 66 books, a chapter number, and optional
verse numbers. A small regex plus the static book table is faster, cheaper, and
more predictable than asking a language model to extract them.
"""

from __future__ import annotations

import re

from dataclasses import dataclass

from backend.scripture.books import (
    ALL_ALIASES,
    BOOKS_BY_ID,
    find_book,
    normalize_prefix,
    resolve_book,
)


# ---------------------------------------------------------------------------
# Reference model
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class BibleReference:
    book_id: str
    book_name: str
    chapter: int
    # Inclusive (start, end) pairs. An empty tuple means the whole chapter.
    verse_ranges: tuple[tuple[int, int], ...] = ()

    @property
    def whole_chapter(self) -> bool:
        return not self.verse_ranges

    @property
    def label(self) -> str:
        return format_reference(
            self.book_name,
            self.chapter,
            self.verse_ranges,
        )


def format_reference(
    book_name: str,
    chapter: int,
    verse_ranges: tuple[tuple[int, int], ...] = (),
) -> str:
    base = f"{book_name} {chapter}"

    if not verse_ranges:
        return base

    parts = []

    for start, end in verse_ranges:
        parts.append(str(start) if start == end else f"{start}-{end}")

    return f"{base}:{','.join(parts)}"


# ---------------------------------------------------------------------------
# Regex
# ---------------------------------------------------------------------------

_PREFIX_PATTERN = r"(?:[1-3](?:st|nd|rd)?|first|second|third|iii|ii|i)"

_ALIAS_PATTERN = "|".join(
    re.escape(alias).replace(r"\ ", r"\s+")
    for alias in ALL_ALIASES
)

_VERSE_RANGE_PATTERN = (
    r"\d{1,3}(?:\s*-\s*\d{1,3})?"
    r"(?:\s*(?:,|;|&|\band\b)\s*"
    rf"(?!\s*(?:{_PREFIX_PATTERN})\s*(?:{_ALIAS_PATTERN}))"
    r"\d{1,3}(?:\s*-\s*\d{1,3})?)*"
)

REFERENCE_RE = re.compile(
    rf"(?<![A-Za-z0-9])"
    rf"(?:(?P<prefix>{_PREFIX_PATTERN})\s*)?"
    rf"(?:(?:epistle|letter)\s+(?:to\s+(?:the\s+)?)?)?"
    rf"(?P<book>{_ALIAS_PATTERN})\s*\.?\s*"
    rf"(?:\b(?:chapter|chap\.?|ch\.?)\s*)?"
    rf"(?P<chapter>\d{{1,3}})"
    rf"(?:\s*(?:[:.]|verses?|vv?\.?)\s*"
    rf"(?P<verses>{_VERSE_RANGE_PATTERN}))?",
    re.IGNORECASE,
)

_VERSE_SEPARATOR_RE = re.compile(r"\s*(?:,|;|&|\band\b)\s*", re.IGNORECASE)
_SINGLE_RANGE_RE = re.compile(r"(\d{1,3})(?:\s*-\s*(\d{1,3}))?")

# Alternative natural phrasings that put the number before the book:
# "chapter 3 of John", "the 23rd Psalm".
_CHAPTER_OF_BOOK_RE = re.compile(
    rf"\bchapter\s+(?P<chapter>\d{{1,3}})\s+of\s+"
    rf"(?:the\s+)?(?:book\s+of\s+)?"
    rf"(?:(?P<prefix>{_PREFIX_PATTERN})\s*)?"
    rf"(?:(?:epistle|letter)\s+(?:to\s+(?:the\s+)?)?)?"
    rf"(?P<book>{_ALIAS_PATTERN})\b",
    re.IGNORECASE,
)
_ORDINAL_PSALM_RE = re.compile(
    r"\b(?P<chapter>\d{1,3})(?:st|nd|rd|th)\s+psalm\b",
    re.IGNORECASE,
)


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------

def _normalize_text(text: str) -> str:
    return (
        text.replace("\u2012", "-")
        .replace("\u2013", "-")
        .replace("\u2014", "-")
        .replace("\u2212", "-")
        .replace("\u00a0", " ")
    )


def _parse_verse_ranges(raw: str | None) -> tuple[tuple[int, int], ...]:
    if not raw:
        return ()

    ranges: list[tuple[int, int]] = []

    for part in _VERSE_SEPARATOR_RE.split(raw):
        match = _SINGLE_RANGE_RE.fullmatch(part.strip())

        if match is None:
            continue

        start = int(match.group(1))
        end = int(match.group(2) or start)

        if end < start:
            start, end = end, start

        ranges.append((start, end))

    return _merge_ranges(tuple(ranges))


def _merge_ranges(
    ranges: tuple[tuple[int, int], ...],
) -> tuple[tuple[int, int], ...]:
    if not ranges:
        return ()

    ordered = sorted(ranges)
    merged: list[list[int]] = [[ordered[0][0], ordered[0][1]]]

    for start, end in ordered[1:]:
        if start <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])

    return tuple((start, end) for start, end in merged)


def _match_to_reference(match: re.Match) -> BibleReference | None:
    number = normalize_prefix(match.group("prefix"))
    alias = " ".join(match.group("book").lower().split())
    book = find_book(number, alias)

    if book is None:
        return None

    chapter = int(match.group("chapter"))

    if chapter < 1:
        return None

    return BibleReference(
        book_id=book.book_id,
        book_name=book.name,
        chapter=chapter,
        verse_ranges=_parse_verse_ranges(match.group("verses")),
    )


def _merge_references(
    references: list[BibleReference],
) -> list[BibleReference]:
    """Combine repeated references to the same chapter and merge ranges."""

    grouped: dict[tuple[str, int], dict] = {}
    order: list[tuple[str, int]] = []

    for reference in references:
        key = (reference.book_id, reference.chapter)

        if key not in grouped:
            grouped[key] = {
                "book_name": reference.book_name,
                "ranges": [],
                "whole": False,
            }
            order.append(key)

        entry = grouped[key]

        if reference.whole_chapter:
            entry["whole"] = True
            entry["ranges"] = []
        elif not entry["whole"]:
            entry["ranges"].extend(reference.verse_ranges)

    merged = []

    for key in order:
        entry = grouped[key]
        ranges = (
            ()
            if entry["whole"]
            else _merge_ranges(tuple(entry["ranges"]))
        )
        merged.append(
            BibleReference(
                book_id=key[0],
                book_name=entry["book_name"],
                chapter=key[1],
                verse_ranges=ranges,
            )
        )

    return merged


def _extra_references(
    text: str,
) -> list[tuple[int, BibleReference]]:
    """Find references phrased with the number before the book name."""

    references: list[tuple[int, BibleReference]] = []

    for match in _CHAPTER_OF_BOOK_RE.finditer(text):
        number = normalize_prefix(match.group("prefix"))
        alias = " ".join(match.group("book").lower().split())
        book = find_book(number, alias)
        chapter = int(match.group("chapter"))

        if book is None or chapter < 1:
            continue

        references.append(
            (
                match.start(),
                BibleReference(
                    book_id=book.book_id,
                    book_name=book.name,
                    chapter=chapter,
                ),
            )
        )

    for match in _ORDINAL_PSALM_RE.finditer(text):
        chapter = int(match.group("chapter"))

        if not 1 <= chapter <= 150:
            continue

        references.append(
            (
                match.start(),
                BibleReference(
                    book_id="PSA",
                    book_name="Psalms",
                    chapter=chapter,
                ),
            )
        )

    return references


def detect_references(text: str) -> list[BibleReference]:
    """Return every Bible reference found in ``text``, in reading order."""

    if not text:
        return []

    normalized = _normalize_text(text)
    found: list[tuple[int, BibleReference | None]] = []

    for match in REFERENCE_RE.finditer(normalized):
        found.append((match.start(), _match_to_reference(match)))

    found.extend(_extra_references(normalized))
    found.sort(key=lambda item: item[0])

    references = [
        reference
        for _, reference in found
        if reference is not None
    ]

    return _merge_references(references)


# ---------------------------------------------------------------------------
# Follow-up references
# ---------------------------------------------------------------------------

_PASSAGE_NOUN_PATTERN = (
    r"(?:verse|verses|chapter|chapters|passage|passages|text|scripture)"
)

# Only reuse the previous passage when the message actually points back at
# it. A bare word like "verse" or "it" appears in too many unrelated
# questions to be a reliable signal on its own.
_FOLLOWUP_CUE_RE = re.compile(
    rf"\b(?:"
    rf"(?:that|this|these|those|same)\s+{_PASSAGE_NOUN_PATTERN}|"
    r"more|again|elaborate|clarify|deeper|referring"
    r")\b",
    re.IGNORECASE,
)

_NEXT_CHAPTER_RE = re.compile(
    r"\b(?:next|following)\s+chapter\b", re.IGNORECASE
)
_PREVIOUS_CHAPTER_RE = re.compile(
    r"\b(?:previous|last|prior|preceding)\s+chapter\b", re.IGNORECASE
)
_SAME_CHAPTER_RE = re.compile(
    r"\b(?:same|this|that)\s+chapter\b", re.IGNORECASE
)
_NEXT_VERSE_RE = re.compile(
    r"\b(?:next|following)\s+verse\b", re.IGNORECASE
)
_PREVIOUS_VERSE_RE = re.compile(
    r"\b(?:previous|last|prior|preceding)\s+verse\b", re.IGNORECASE
)
_VERSE_NUMBER_RE = re.compile(
    r"\bverses?\s+(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?\b",
    re.IGNORECASE,
)
_CHAPTER_NUMBER_RE = re.compile(
    r"\bchapter\s+(\d{1,3})\b", re.IGNORECASE
)
_DEMONSTRATIVE_PASSAGE_RE = re.compile(
    rf"\b(?:that|this|these|those|same)\s+{_PASSAGE_NOUN_PATTERN}\b",
    re.IGNORECASE,
)
_DEMONSTRATIVE_MEANING_RE = re.compile(
    r"\b(?:that|this)\s+(?:mean|means|implied|imply)\b",
    re.IGNORECASE,
)
_CONTINUATION_RE = re.compile(
    r"\b(?:more|again|elaborate|clarify|deeper)\b",
    re.IGNORECASE,
)
_EXPAND_RE = re.compile(
    r"\b(?:expand|unpack|elaborate)\s+(?:on\s+)?(?:that|this|it)\b",
    re.IGNORECASE,
)


def looks_like_followup(text: str) -> bool:
    return bool(text and _FOLLOWUP_CUE_RE.search(_normalize_text(text)))


def _chapter_reference(book_id: str, chapter: int) -> list[BibleReference]:
    book = BOOKS_BY_ID.get(book_id)

    if book is None or not 1 <= chapter <= book.chapters:
        return []

    return [
        BibleReference(
            book_id=book.book_id,
            book_name=book.name,
            chapter=chapter,
        )
    ]


def _first_verse(reference: BibleReference) -> int | None:
    if not reference.verse_ranges:
        return None

    return min(start for start, _ in reference.verse_ranges)


def _last_verse(reference: BibleReference) -> int | None:
    if not reference.verse_ranges:
        return None

    return max(end for _, end in reference.verse_ranges)


def resolve_relative_references(
    message: str,
    active_references: list[BibleReference],
) -> list[BibleReference]:
    """Resolve "that verse", "next chapter", "verse 17" against the active text."""

    if not message or not active_references:
        return []

    text = _normalize_text(message)
    base = active_references[0]

    if _NEXT_CHAPTER_RE.search(text):
        return _chapter_reference(base.book_id, base.chapter + 1)

    if _PREVIOUS_CHAPTER_RE.search(text):
        return _chapter_reference(base.book_id, base.chapter - 1)

    if _SAME_CHAPTER_RE.search(text):
        return _chapter_reference(base.book_id, base.chapter)

    if _NEXT_VERSE_RE.search(text):
        last = _last_verse(base)

        if last is None:
            return []

        return [
            BibleReference(
                book_id=base.book_id,
                book_name=base.book_name,
                chapter=base.chapter,
                verse_ranges=((last + 1, last + 1),),
            )
        ]

    if _PREVIOUS_VERSE_RE.search(text):
        first = _first_verse(base)

        if first is None or first <= 1:
            return []

        return [
            BibleReference(
                book_id=base.book_id,
                book_name=base.book_name,
                chapter=base.chapter,
                verse_ranges=((first - 1, first - 1),),
            )
        ]

    verse_match = _VERSE_NUMBER_RE.search(text)

    if verse_match is not None:
        start = int(verse_match.group(1))
        end = int(verse_match.group(2) or start)

        if end < start:
            start, end = end, start

        if start < 1:
            return []

        return [
            BibleReference(
                book_id=base.book_id,
                book_name=base.book_name,
                chapter=base.chapter,
                verse_ranges=((start, end),),
            )
        ]

    chapter_match = _CHAPTER_NUMBER_RE.search(text)

    if chapter_match is not None:
        return _chapter_reference(
            base.book_id,
            int(chapter_match.group(1)),
        )

    if _DEMONSTRATIVE_PASSAGE_RE.search(text):
        return [base]

    if (
        _DEMONSTRATIVE_MEANING_RE.search(text)
        or _CONTINUATION_RE.search(text)
        or _EXPAND_RE.search(text)
    ):
        # A generic "tell me more" refers to the whole previous turn, which
        # may have included more than one passage.
        return list(active_references)

    return []


def references_from_contexts(contexts: list[dict]) -> list[BibleReference]:
    """Rebuild references from stored citation passages."""

    references = []

    for context in contexts or []:
        if not isinstance(context, dict):
            continue

        book_id = context.get("book_id")

        if not book_id:
            book = resolve_book(str(context.get("book_name", "")))
            book_id = book.book_id if book else None

        if not book_id or book_id not in BOOKS_BY_ID:
            continue

        try:
            chapter = int(context.get("chapter"))
        except (TypeError, ValueError):
            continue

        range_values = context.get("verse_ranges") or []
        verse_ranges = []

        for value in range_values:
            try:
                start, end = int(value[0]), int(value[1])
            except (TypeError, ValueError, IndexError):
                continue

            if start < 1:
                continue

            if end < start:
                start, end = end, start

            verse_ranges.append((start, end))

        references.append(
            BibleReference(
                book_id=book_id,
                book_name=BOOKS_BY_ID[book_id].name,
                chapter=chapter,
                verse_ranges=_merge_ranges(tuple(verse_ranges)),
            )
        )

    return references
