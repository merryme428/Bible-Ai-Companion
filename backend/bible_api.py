"""Bible API client and routes backed by the Free Use Bible API.

The translation catalog is the source of truth for translation identifiers.
Only translations whose license allows derivative works and commercial use
are exposed to the reader and to AI processing, as required by the API's
licensing guidance for generative AI.
"""

from __future__ import annotations

import asyncio
import copy
import logging
import time

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
import httpx

from backend.bible_ids import (
    BOOK_CODE_PATTERN,
    DEFAULT_TRANSLATION,
    KJV_TRANSLATION,
    license_allows_ai_processing,
    normalize_book_code,
    normalize_chapter_number,
    normalize_translation_code,
    translation_abbreviation,
    translation_attribution,
    translation_full_name,
)
from backend.security.rate_limit_config import bible_request_limit


logger = logging.getLogger("sheeps.bible")

# Create Bible API router. The rate limit is applied to all routes so the
# proxy cannot be used to flood the upstream Bible API.
router = APIRouter(
    prefix="/api/bible",
    tags=["Bible"],
    dependencies=[Depends(bible_request_limit)],
)

# Bible API configuration
BIBLE_API_BASE_URL = "https://bible.helloao.org/api"
BIBLE_REQUEST_TIMEOUT_SECONDS = 20.0

_TRANSLATION_CACHE_TTL_SECONDS = 3600.0
_BOOKS_CACHE_TTL_SECONDS = 3600.0
_CHAPTER_CACHE_TTL_SECONDS = 3600.0

_BOOKS_CACHE_MAX_ENTRIES = 64
_CHAPTER_CACHE_MAX_ENTRIES = 256

_translations_cache: dict[str, Any] = {
    "fetched_at": 0.0,
    "by_id": {},
}
_translations_lock = asyncio.Lock()

# translation_id -> (monotonic timestamp, books payload)
_books_cache: dict[str, tuple[float, dict]] = {}

# (translation_id, book_code, chapter, simple) -> (timestamp, payload)
_chapter_cache: dict[tuple[str, str, int, bool], tuple[float, dict]] = {}


def clear_bible_cache() -> None:
    """Clear all in-process Bible caches (used by tests)."""

    _translations_cache["fetched_at"] = 0.0
    _translations_cache["by_id"] = {}
    _books_cache.clear()
    _chapter_cache.clear()


def _prune_cache(cache: dict, max_entries: int) -> None:
    if len(cache) <= max_entries:
        return

    overflow = len(cache) - max_entries
    oldest = sorted(
        cache.items(),
        key=lambda item: item[1][0],
    )[:overflow]

    for key, _ in oldest:
        cache.pop(key, None)


async def _fetch_json(url: str) -> dict:
    try:
        # trust_env=False keeps proxy environment variables from silently
        # routing this request somewhere unexpected.
        async with httpx.AsyncClient(
            timeout=BIBLE_REQUEST_TIMEOUT_SECONDS,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            response = await client.get(url)
            response.raise_for_status()
            return response.json()

    except httpx.TimeoutException:
        raise HTTPException(
            status_code=504,
            detail="Bible API request timed out.",
        )

    except httpx.HTTPStatusError as error:
        if error.response.status_code == 404:
            raise HTTPException(
                status_code=404,
                detail="Bible book or chapter not found.",
            )

        raise HTTPException(
            status_code=502,
            detail="Bible API returned an error.",
        )

    except httpx.RequestError:
        raise HTTPException(
            status_code=503,
            detail="Unable to connect to Bible API.",
        )

    except ValueError:
        raise HTTPException(
            status_code=502,
            detail="Invalid JSON response from Bible API.",
        )


async def fetch_bible_data(
    translation_or_endpoint: str,
    book: str | None = None,
    chapter: int | None = None,
    *,
    simple: bool = False,
):
    """Fetch data from the Free Use Bible API.

    New callers pass ``(translation, book, chapter)``. A single string
    argument is still accepted as a raw API endpoint for compatibility with
    older callers.
    """

    if book is None and chapter is None:
        endpoint = str(translation_or_endpoint).strip().lstrip("/")

        if endpoint.startswith("api/"):
            endpoint = endpoint[4:]
    elif book is not None and chapter is not None:
        try:
            translation = normalize_translation_code(translation_or_endpoint)
            book_code = normalize_book_code(book)
            chapter_number = normalize_chapter_number(chapter)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))

        variant = ".simple.json" if simple else ".json"
        endpoint = f"{translation}/{book_code}/{chapter_number}{variant}"
    else:
        raise HTTPException(
            status_code=400,
            detail="Translation, book, and chapter are required.",
        )

    url = f"{BIBLE_API_BASE_URL}/{endpoint}"
    return await _fetch_json(url)


def _normalize_catalog_entry(entry: dict) -> dict | None:
    if not isinstance(entry, dict):
        return None

    try:
        translation_id = normalize_translation_code(entry.get("id"))
    except ValueError:
        return None

    license_info = entry.get("license")

    if not isinstance(license_info, dict):
        license_info = None

    meta = {
        "id": translation_id,
        "name": str(entry.get("name") or translation_id),
        "englishName": str(
            entry.get("englishName") or entry.get("name") or translation_id
        ),
        "shortName": str(entry.get("shortName") or translation_id),
        "language": str(entry.get("language") or ""),
        "languageName": str(entry.get("languageName") or ""),
        "languageEnglishName": str(
            entry.get("languageEnglishName") or entry.get("languageName") or ""
        ),
        "textDirection": str(entry.get("textDirection") or "ltr"),
        "website": entry.get("website") or None,
        "licenseUrl": entry.get("licenseUrl") or entry.get("website") or None,
        "license": license_info,
        "aiAllowed": license_allows_ai_processing(license_info),
        "attributionRequired": bool(
            license_info and license_info.get("attribution") == "required"
        ),
        "numberOfBooks": entry.get("numberOfBooks"),
        "totalNumberOfChapters": entry.get("totalNumberOfChapters"),
        "totalNumberOfVerses": entry.get("totalNumberOfVerses"),
    }

    meta["abbreviation"] = translation_abbreviation(meta)
    meta["fullName"] = translation_full_name(meta)
    meta["attributionText"] = translation_attribution(meta)
    return meta


async def get_translation_catalog(force_refresh: bool = False) -> dict[str, dict]:
    """Return the normalized translation catalog keyed by translation id."""

    now = time.monotonic()
    cached = _translations_cache["by_id"]

    if (
        not force_refresh
        and cached
        and now - _translations_cache["fetched_at"]
        <= _TRANSLATION_CACHE_TTL_SECONDS
    ):
        return cached

    async with _translations_lock:
        now = time.monotonic()
        cached = _translations_cache["by_id"]

        if (
            not force_refresh
            and cached
            and now - _translations_cache["fetched_at"]
            <= _TRANSLATION_CACHE_TTL_SECONDS
        ):
            return cached

        try:
            data = await fetch_bible_data("available_translations.json")
        except HTTPException:
            if cached:
                logger.warning(
                    "Bible translation catalog refresh failed; using cached catalog."
                )
                return cached
            raise

        raw_translations = data.get("translations") if isinstance(data, dict) else None

        if not isinstance(raw_translations, list) or not raw_translations:
            if cached:
                logger.warning(
                    "Bible translation catalog response was invalid; using cached catalog."
                )
                return cached
            raise HTTPException(
                status_code=502,
                detail="Invalid Bible translation catalog response.",
            )

        by_id: dict[str, dict] = {}

        for entry in raw_translations:
            meta = _normalize_catalog_entry(entry)

            if meta is not None:
                by_id[meta["id"]] = meta

        if not by_id:
            if cached:
                return cached
            raise HTTPException(
                status_code=502,
                detail="Bible translation catalog contained no translations.",
            )

        _translations_cache["by_id"] = by_id
        _translations_cache["fetched_at"] = time.monotonic()
        return by_id


async def require_translation(
    translation_id: str,
    *,
    allow_restricted: bool = False,
) -> dict:
    """Validate a translation id against the catalog and its license."""

    try:
        normalized = normalize_translation_code(translation_id)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))

    catalog = await get_translation_catalog()
    meta = catalog.get(normalized)

    if meta is None:
        raise HTTPException(
            status_code=404,
            detail="Bible translation not found.",
        )

    if not allow_restricted and not meta.get("aiAllowed"):
        raise HTTPException(
            status_code=403,
            detail=(
                "This Bible translation is not licensed for AI-assisted use "
                "in Sheep's."
            ),
        )

    return meta


def public_translation_metadata(meta: dict) -> dict:
    """Shape translation metadata returned to the frontend and AI layer."""

    return {
        "id": meta["id"],
        "name": meta["name"],
        "englishName": meta["englishName"],
        "fullName": meta["fullName"],
        "shortName": meta["shortName"],
        "abbreviation": meta["abbreviation"],
        "language": meta["language"],
        "languageName": meta["languageName"],
        "languageEnglishName": meta["languageEnglishName"],
        "textDirection": meta["textDirection"],
        "website": meta.get("website"),
        "licenseUrl": meta.get("licenseUrl"),
        "license": meta.get("license"),
        "aiAllowed": bool(meta.get("aiAllowed")),
        "attributionRequired": bool(meta.get("attributionRequired")),
        "attributionText": meta.get("attributionText"),
    }


async def get_available_translations() -> list[dict]:
    """Return only translations whose license permits Sheep's AI use."""

    catalog = await get_translation_catalog()
    allowed = [
        meta for meta in catalog.values() if meta.get("aiAllowed")
    ]
    return [public_translation_metadata(meta) for meta in allowed]


async def fetch_bible_books(translation: str) -> dict:
    """Return the book list for a translation, with caching."""

    meta = await require_translation(translation)
    translation_id = meta["id"]
    now = time.monotonic()
    cached = _books_cache.get(translation_id)

    if cached is not None:
        fetched_at, payload = cached

        if now - fetched_at <= _BOOKS_CACHE_TTL_SECONDS:
            return copy.deepcopy(payload)

    data = await fetch_bible_data(f"{translation_id}/books.json")

    if not isinstance(data, dict) or not isinstance(data.get("books"), list):
        raise HTTPException(
            status_code=502,
            detail="Invalid Bible book list response.",
        )

    translation_info = data.get("translation")

    if isinstance(translation_info, dict):
        translation_info = dict(translation_info)
        translation_info.update(
            {
                "id": meta["id"],
                "name": meta["name"],
                "englishName": meta["englishName"],
                "shortName": meta["shortName"],
                "language": meta["language"],
                "languageName": meta["languageName"],
                "languageEnglishName": meta["languageEnglishName"],
                "license": meta.get("license"),
                "licenseUrl": meta.get("licenseUrl"),
                "website": meta.get("website"),
                "attributionRequired": meta.get("attributionRequired"),
                "attributionText": meta.get("attributionText"),
            }
        )
        data["translation"] = translation_info
    else:
        data["translation"] = public_translation_metadata(meta)

    _books_cache[translation_id] = (now, copy.deepcopy(data))
    _prune_cache(_books_cache, _BOOKS_CACHE_MAX_ENTRIES)
    return data


async def fetch_bible_chapter(
    translation: str,
    book: str,
    chapter: int,
    *,
    simple: bool = False,
) -> dict:
    """Return one chapter for a selected translation, with caching.

    The cache key is ``(translation, book, chapter, variant)``. This function
    never substitutes a different translation when the selected one is
    unavailable.
    """

    meta = await require_translation(translation)
    translation_id = meta["id"]

    try:
        book_code = normalize_book_code(book)
        chapter_number = normalize_chapter_number(chapter)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))

    variant = bool(simple)
    key = (translation_id, book_code, chapter_number, variant)
    now = time.monotonic()
    cached = _chapter_cache.get(key)

    if cached is not None:
        fetched_at, payload = cached

        if now - fetched_at <= _CHAPTER_CACHE_TTL_SECONDS:
            return copy.deepcopy(payload)

    data = await fetch_bible_data(
        translation_id,
        book_code,
        chapter_number,
        simple=variant,
    )

    if (
        not isinstance(data, dict)
        or not isinstance(data.get("chapter"), dict)
        or not isinstance(data["chapter"].get("content"), list)
    ):
        raise HTTPException(
            status_code=502,
            detail="Invalid Bible chapter response.",
        )

    data["translation"] = public_translation_metadata(meta)
    _chapter_cache[key] = (now, copy.deepcopy(data))
    _prune_cache(_chapter_cache, _CHAPTER_CACHE_MAX_ENTRIES)
    return data


def extract_simple_verse_numbers(data: dict) -> set[int]:
    """Return verse numbers from a simple chapter response."""

    content = (
        data.get("chapter", {}).get("content", [])
        if isinstance(data, dict)
        else []
    )
    numbers: set[int] = set()

    for item in content or []:
        if not isinstance(item, dict) or item.get("type") != "verse":
            continue

        try:
            numbers.add(int(item.get("number")))
        except (TypeError, ValueError):
            continue

    return numbers


# Retrieve the allowed translation catalog
@router.get("/translations")
async def get_bible_translations():
    translations = await get_available_translations()
    return {
        "default": DEFAULT_TRANSLATION,
        "translations": translations,
    }


# Retrieve Bible books for the selected translation (defaults to KJV)
@router.get("/books")
async def get_bible_books(
    translation: str = Query(default=DEFAULT_TRANSLATION),
):
    return await fetch_bible_books(translation)


# Retrieve a specific Bible chapter in the selected translation
@router.get("/{book}/{chapter}")
async def get_bible_chapter(
    book: str,
    chapter: int,
    translation: str = Query(default=DEFAULT_TRANSLATION),
    simple: bool = Query(default=False),
):
    book_code = book.upper().strip()

    if not BOOK_CODE_PATTERN.fullmatch(book_code):
        raise HTTPException(
            status_code=400,
            detail="Invalid Bible book code.",
        )

    if not 1 <= chapter <= 150:
        raise HTTPException(
            status_code=400,
            detail="Chapter must be between 1 and 150.",
        )

    return await fetch_bible_chapter(
        translation,
        book_code,
        chapter,
        simple=simple,
    )
