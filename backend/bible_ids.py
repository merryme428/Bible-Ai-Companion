"""Shared Bible identifier validation and translation display helpers.

These helpers are pure functions so Pydantic schemas and request handlers can
use them without importing the HTTP router.
"""

from __future__ import annotations

import re

DEFAULT_TRANSLATION = "eng_kjv"
# Kept for callers that used the old constant name.
KJV_TRANSLATION = DEFAULT_TRANSLATION

TRANSLATION_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$")
BOOK_CODE_PATTERN = re.compile(r"^(?:[A-Z]{3}|[1-3][A-Z]{2})$")


def normalize_translation_code(value: str) -> str:
    """Trim and validate a Bible translation identifier from the catalog."""

    if not isinstance(value, str):
        raise ValueError("Invalid Bible translation code.")

    normalized = value.strip()

    if not normalized or not TRANSLATION_ID_PATTERN.fullmatch(normalized):
        raise ValueError("Invalid Bible translation code.")

    return normalized


def normalize_book_code(value: str) -> str:
    """Trim and validate a three-character USFM-style book code."""

    if not isinstance(value, str):
        raise ValueError("Invalid Bible book code.")

    normalized = value.strip().upper()

    if not BOOK_CODE_PATTERN.fullmatch(normalized):
        raise ValueError("Invalid Bible book code.")

    return normalized


def normalize_chapter_number(value: int | str) -> int:
    """Return a chapter number within the supported range."""

    try:
        chapter = int(value)
    except (TypeError, ValueError) as error:
        raise ValueError("Chapter must be a number.") from error

    if not 1 <= chapter <= 150:
        raise ValueError("Chapter must be between 1 and 150.")

    return chapter


def license_allows_ai_processing(license_info: dict | None) -> bool:
    """Return True only when the license permits AI and derivative use.

    The Free Use Bible API guide says to require both
    ``license.commercialUse == "allowed"`` and
    ``license.derivatives == "allowed"`` when an app feeds text to
    generative AI.
    """

    if not isinstance(license_info, dict):
        return False

    return (
        license_info.get("commercialUse") == "allowed"
        and license_info.get("derivatives") == "allowed"
    )


def translation_abbreviation(meta: dict) -> str:
    """Return the short label used in the UI and AI prompt."""

    if meta.get("id") == DEFAULT_TRANSLATION:
        return "KJV"

    return (
        str(meta.get("shortName") or "").strip()
        or str(meta.get("id") or "").strip()
    )


def translation_full_name(meta: dict) -> str:
    """Return the human-readable translation name."""

    return (
        str(meta.get("englishName") or "").strip()
        or str(meta.get("name") or "").strip()
        or translation_abbreviation(meta)
    )


def translation_attribution(meta: dict) -> str | None:
    """Return the required attribution text, or None when not required."""

    license_info = meta.get("license") or {}

    if license_info.get("attribution") != "required":
        return None

    short_name = str(meta.get("shortName") or meta.get("id") or "").strip()
    full_name = translation_full_name(meta)

    if short_name and short_name.lower() not in full_name.lower():
        return f"{full_name} ({short_name})"

    return full_name
