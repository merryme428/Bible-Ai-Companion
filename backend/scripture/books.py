"""Static King James Version book table.

The table is the single source of truth for book ids, display names, chapter
counts, and the English aliases users type in chat. Keeping it static means
reference detection works without a network call and cannot drift between
requests.

Aliases for the numbered books are stored *without* their number prefix. The
reference parser captures the prefix (``1``, ``I``, ``First``, ...) separately
and combines it with the alias, so ``John`` and ``1 John`` stay distinct.
"""

from __future__ import annotations

import re

from dataclasses import dataclass


@dataclass(frozen=True)
class BookInfo:
    book_id: str
    name: str
    chapters: int


# (book id, display name, chapter count, aliases)
_BOOK_ROWS: tuple[tuple[str, str, int, tuple[str, ...]], ...] = (
    ("GEN", "Genesis", 50, ("genesis", "gen")),
    ("EXO", "Exodus", 40, ("exodus", "exo", "exod")),
    ("LEV", "Leviticus", 27, ("leviticus", "lev", "levi")),
    ("NUM", "Numbers", 36, ("numbers", "num", "numb")),
    ("DEU", "Deuteronomy", 34, ("deuteronomy", "deut", "deu")),
    ("JOS", "Joshua", 24, ("joshua", "josh", "jos")),
    ("JDG", "Judges", 21, ("judges", "judg", "jdgs")),
    ("RUT", "Ruth", 4, ("ruth", "rut", "rth")),
    ("1SA", "1 Samuel", 31, ("samuel", "sam", "sa")),
    ("2SA", "2 Samuel", 24, ("samuel", "sam", "sa")),
    ("1KI", "1 Kings", 22, ("kings", "kgs", "kin", "ki")),
    ("2KI", "2 Kings", 25, ("kings", "kgs", "kin", "ki")),
    ("1CH", "1 Chronicles", 29, ("chronicles", "chron", "chr")),
    ("2CH", "2 Chronicles", 36, ("chronicles", "chron", "chr")),
    ("EZR", "Ezra", 10, ("ezra", "ezr")),
    ("NEH", "Nehemiah", 13, ("nehemiah", "neh")),
    ("EST", "Esther", 10, ("esther", "esth", "est")),
    ("JOB", "Job", 42, ("job",)),
    ("PSA", "Psalms", 150, ("psalms", "psalm", "ps", "psa", "pss")),
    ("PRO", "Proverbs", 31, ("proverbs", "proverb", "prov", "pro")),
    ("ECC", "Ecclesiastes", 12, ("ecclesiastes", "eccles", "eccl", "ecc")),
    (
        "SNG",
        "Song of Solomon",
        8,
        (
            "song of solomon",
            "song of songs",
            "canticles",
            "canticle",
            "sos",
            "sng",
        ),
    ),
    ("ISA", "Isaiah", 66, ("isaiah", "isa")),
    ("JER", "Jeremiah", 52, ("jeremiah", "jer", "jerem")),
    ("LAM", "Lamentations", 5, ("lamentations of jeremiah", "lamentations", "lamentation", "lam")),
    ("EZK", "Ezekiel", 48, ("ezekiel", "ezek", "eze")),
    ("DAN", "Daniel", 12, ("daniel", "dan")),
    ("HOS", "Hosea", 14, ("hosea", "hos")),
    ("JOL", "Joel", 3, ("joel", "jol")),
    ("AMO", "Amos", 9, ("amos", "amo")),
    ("OBA", "Obadiah", 1, ("obadiah", "obad", "oba")),
    ("JON", "Jonah", 4, ("jonah", "jon")),
    ("MIC", "Micah", 7, ("micah", "mic")),
    ("NAM", "Nahum", 3, ("nahum", "nah")),
    ("HAB", "Habakkuk", 3, ("habakkuk", "hab")),
    ("ZEP", "Zephaniah", 3, ("zephaniah", "zeph", "zep")),
    ("HAG", "Haggai", 2, ("haggai", "hag")),
    ("ZEC", "Zechariah", 14, ("zechariah", "zech", "zec")),
    ("MAL", "Malachi", 4, ("malachi", "mal")),
    ("MAT", "Matthew", 28, ("matthew", "matt", "mat")),
    ("MRK", "Mark", 16, ("mark", "mrk", "mk")),
    ("LUK", "Luke", 24, ("luke", "luk")),
    ("JHN", "John", 21, ("john", "jhn", "jn")),
    ("ACT", "Acts", 28, ("acts of the apostles", "acts", "act")),
    ("ROM", "Romans", 16, ("romans", "rom")),
    ("1CO", "1 Corinthians", 16, ("corinthians", "cor", "co")),
    ("2CO", "2 Corinthians", 13, ("corinthians", "cor", "co")),
    ("GAL", "Galatians", 6, ("galatians", "gal")),
    ("EPH", "Ephesians", 6, ("ephesians", "eph")),
    ("PHP", "Philippians", 4, ("philippians", "phil", "php")),
    ("COL", "Colossians", 4, ("colossians", "col")),
    ("1TH", "1 Thessalonians", 5, ("thessalonians", "thess", "thes")),
    ("2TH", "2 Thessalonians", 3, ("thessalonians", "thess", "thes")),
    ("1TI", "1 Timothy", 6, ("timothy", "tim")),
    ("2TI", "2 Timothy", 4, ("timothy", "tim")),
    ("TIT", "Titus", 3, ("titus", "tit")),
    ("PHM", "Philemon", 1, ("philemon", "philem", "phlm")),
    ("HEB", "Hebrews", 13, ("hebrews", "heb")),
    ("JAS", "James", 5, ("james", "jas", "jam")),
    ("1PE", "1 Peter", 5, ("peter", "pet")),
    ("2PE", "2 Peter", 3, ("peter", "pet")),
    ("1JN", "1 John", 5, ("john", "jn")),
    ("2JN", "2 John", 1, ("john", "jn")),
    ("3JN", "3 John", 1, ("john", "jn")),
    ("JUD", "Jude", 1, ("jude", "jud")),
    (
        "REV",
        "Revelation",
        22,
        (
            "revelation of jesus christ",
            "revelation of john",
            "revelation",
            "revelations",
            "rev",
            "apocalypse",
        ),
    ),
)


def _build_indexes():
    books_by_id: dict[str, BookInfo] = {}
    aliases: dict[tuple[int | None, str], str] = {}
    simple_aliases: dict[str, str] = {}

    for book_id, name, chapters, book_aliases in _BOOK_ROWS:
        books_by_id[book_id] = BookInfo(book_id, name, chapters)

        number = int(book_id[0]) if book_id[0] in "123" else None

        for alias in book_aliases:
            normalized = " ".join(alias.lower().split())
            aliases[(number, normalized)] = book_id

            if number is None:
                simple_aliases[normalized] = book_id

    return books_by_id, aliases, simple_aliases


BOOKS_BY_ID, ALIAS_TO_ID, SIMPLE_ALIAS_TO_ID = _build_indexes()

ALL_ALIASES: tuple[str, ...] = tuple(
    sorted(
        {alias for _, alias in ALIAS_TO_ID},
        key=lambda value: (-len(value), value),
    )
)


_PREFIX_NUMBERS = {
    "1": 1,
    "1st": 1,
    "i": 1,
    "first": 1,
    "2": 2,
    "2nd": 2,
    "ii": 2,
    "second": 2,
    "3": 3,
    "3rd": 3,
    "iii": 3,
    "third": 3,
}


def normalize_prefix(value: str | None) -> int | None:
    """Turn ``1``, ``I``, ``First``, ``1st`` (etc.) into 1, 2 or 3."""

    if value is None:
        return None

    return _PREFIX_NUMBERS.get(value.strip().lower())


def find_book(number: int | None, alias: str) -> BookInfo | None:
    """Return the book for a (number prefix, alias) pair."""

    book_id = ALIAS_TO_ID.get((number, alias))

    if book_id is None:
        return None

    return BOOKS_BY_ID.get(book_id)


def resolve_book(value: str) -> BookInfo | None:
    """Resolve a full book code or name such as ``JHN`` or ``1 Corinthians``."""

    if not value:
        return None

    normalized = " ".join(value.strip().lower().split())

    if not normalized:
        return None

    book = BOOKS_BY_ID.get(normalized.upper())

    if book is not None:
        return book

    book_id = SIMPLE_ALIAS_TO_ID.get(normalized)

    if book_id is not None:
        return BOOKS_BY_ID[book_id]

    return _resolve_prefixed_alias(normalized)


def _resolve_prefixed_alias(normalized: str) -> BookInfo | None:
    match = re.fullmatch(
        r"(1|2|3|i{1,3}|first|second|third|1st|2nd|3rd)\s+(.+)",
        normalized,
    )

    if match is None:
        return None

    number = normalize_prefix(match.group(1))
    book_id = ALIAS_TO_ID.get((number, match.group(2).strip()))

    if book_id is None:
        return None

    return BOOKS_BY_ID[book_id]


def is_valid_chapter(book_id: str, chapter: int) -> bool:
    book = BOOKS_BY_ID.get(book_id.upper())

    if book is None:
        return False

    return 1 <= chapter <= book.chapters
