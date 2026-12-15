"""HTTP client and response normalizer for the Christ Himself Daily Devotional API.

Official API documentation: https://christhimself.com/developers/
Official endpoint:          https://christhimself.com/api/v1/today
Content license:            CC BY-NC-SA 4.0 (© 2026 Steve Moitozo)

IMPORTANT: This module never calls any AI provider. It fetches pre-written
English devotional content directly from the Christ Himself public JSON API.
"""

from __future__ import annotations

import datetime as dt
import logging
import re
from typing import Any
from urllib.parse import urljoin, urlparse

import httpx

from backend import settings

logger = logging.getLogger("sheeps.devotional")

DEFAULT_SOURCE_NAME = "Christ Himself — A Daily Devotional"
DEFAULT_SOURCE_URL = "https://christhimself.com/"
DEFAULT_AUTHOR = "Steve Moitozo"
DEFAULT_COPYRIGHT = "© 2026 Steve Moitozo"
DEFAULT_LICENSE_NAME = "CC BY-NC-SA 4.0"
DEFAULT_LICENSE_FULL_NAME = (
    "Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International"
)
DEFAULT_LICENSE_URL = "https://creativecommons.org/licenses/by-nc-sa/4.0/"
DEFAULT_SCRIPTURE_TRANSLATION = "Berean Standard Bible (BSB)"
DEFAULT_VERSE_SCHEDULE = "Daily Light on the Path (Bagster Family, London)"

ALLOWED_API_HOSTS = frozenset({"christhimself.com", "www.christhimself.com"})
REQUEST_HEADERS = {
    "User-Agent": "SheepsBibleAICompanion/1.0 (+https://sheeps-companion.onrender.com)",
    "Accept": "application/json",
}

_PERIOD_LABELS = {
    "am": "Morning",
    "pm": "Evening",
}

# Official 4R reflection question labels used by Christ Himself (devotional.v5.js).
_QUESTION_ORDER: tuple[tuple[str, str], ...] = (
    ("ramifications", "Reflect"),
    ("repentance", "Repent"),
    ("rejoice", "Rejoice"),
    ("request", "Request"),
)

_DEVOTIONAL_PATH_DATE_RE = re.compile(r"/api/v1/devotionals/(\d{2}-\d{2})\.json$")


class DevotionalUpstreamError(Exception):
    """Raised when the Christ Himself API is unreachable or returns invalid data."""

    def __init__(self, message: str, *, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def build_attribution() -> dict[str, str]:
    """Return official attribution and CC BY-NC-SA 4.0 licensing metadata."""

    return {
        "source_name": DEFAULT_SOURCE_NAME,
        "source_url": DEFAULT_SOURCE_URL,
        "author": DEFAULT_AUTHOR,
        "copyright": DEFAULT_COPYRIGHT,
        "license_name": DEFAULT_LICENSE_NAME,
        "license_full_name": DEFAULT_LICENSE_FULL_NAME,
        "license_url": DEFAULT_LICENSE_URL,
        "scripture_translation": DEFAULT_SCRIPTURE_TRANSLATION,
        "verse_schedule": DEFAULT_VERSE_SCHEDULE,
    }


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()


def _safe_https_url(value: Any) -> str | None:
    text = _clean_text(value)
    if not text:
        return None
    parsed = urlparse(text)
    if parsed.scheme != "https" or not parsed.netloc:
        return None
    return text


def _validate_api_url(url: str) -> str:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in ALLOWED_API_HOSTS:
        raise DevotionalUpstreamError(
            "Devotional API redirected to an untrusted host."
        )
    return url


def _date_specific_url(api_url: str, target_date: dt.date) -> str:
    parsed = urlparse(api_url)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    mm_dd = target_date.strftime("%m-%d")
    return _validate_api_url(f"{origin}/api/v1/devotionals/{mm_dd}.json")


def _payload_matches_mm_dd(raw: dict[str, Any], target_date: dt.date) -> bool:
    expected_mm_dd = target_date.strftime("%m-%d")
    raw_date = _clean_text(raw.get("date"))
    if raw_date and len(raw_date) >= 5 and raw_date[-5:] == expected_mm_dd:
        return True
    return False


def _normalize_questions(raw_questions: Any) -> list[dict[str, str]]:
    if not isinstance(raw_questions, dict):
        return []

    items: list[dict[str, str]] = []
    seen: set[str] = set()

    for key, label in _QUESTION_ORDER:
        prompt = _clean_text(raw_questions.get(key))
        if prompt:
            items.append({"key": key, "label": label, "prompt": prompt})
            seen.add(key)

    # Preserve any additional reflection question keys if the API ever adds them.
    for key, value in raw_questions.items():
        if key in seen:
            continue
        prompt = _clean_text(value)
        if prompt:
            label = str(key).replace("_", " ").strip().title() or "Reflect"
            items.append({"key": str(key), "label": label, "prompt": prompt})

    return items


def _normalize_verses(raw_verses: Any) -> list[dict[str, str]]:
    if not isinstance(raw_verses, list):
        return []

    verses: list[dict[str, str]] = []
    for entry in raw_verses:
        if not isinstance(entry, dict):
            continue
        reference = _clean_text(entry.get("reference"))
        text = _clean_text(entry.get("text"))
        if reference or text:
            verses.append({"reference": reference, "text": text})

    return verses


def _normalize_period(raw_period: Any) -> dict[str, Any] | None:
    if not isinstance(raw_period, dict):
        return None

    period_code = _clean_text(raw_period.get("period")).lower()
    if period_code not in {"am", "pm"}:
        return None

    languages = raw_period.get("languages")
    if not isinstance(languages, dict):
        return None

    en = languages.get("en")
    if not isinstance(en, dict):
        return None

    raw_theme = en.get("theme")
    theme_reference = ""
    theme_text = ""
    if isinstance(raw_theme, dict):
        theme_reference = _clean_text(raw_theme.get("reference"))
        theme_text = _clean_text(raw_theme.get("text"))

    summary = _clean_text(en.get("summary"))
    verses = _normalize_verses(en.get("verses"))
    questions = _normalize_questions(en.get("questions"))

    # Require at least some real English devotional content.
    if not any((theme_reference, theme_text, summary, verses, questions)):
        return None

    label = _PERIOD_LABELS[period_code]
    upstream_title = _clean_text(en.get("title"))

    audio_map = raw_period.get("audio")
    audio_url = (
        _safe_https_url(audio_map.get("en"))
        if isinstance(audio_map, dict)
        else None
    )

    return {
        "period": period_code,
        "label": label,
        "title": upstream_title or f"{label} Devotional",
        "theme": {
            "reference": theme_reference,
            "text": theme_text,
        },
        "summary": summary,
        "verses": verses,
        "questions": questions,
        "audio_url": audio_url,
    }


def normalize_devotional_response(
    raw: Any,
    *,
    target_date: dt.date,
    source_api_url: str,
) -> dict[str, Any]:
    """Extract and validate English devotional fields from the official API response.

    Never invents undocumented fields; handles missing optional fields gracefully.
    """

    if not isinstance(raw, dict):
        raise DevotionalUpstreamError("Devotional API returned a non-object JSON payload.")

    raw_periods = raw.get("periods")
    if not isinstance(raw_periods, list) or not raw_periods:
        raise DevotionalUpstreamError("Devotional API response is missing periods.")

    periods: list[dict[str, Any]] = []
    for item in raw_periods:
        normalized = _normalize_period(item)
        if normalized is not None:
            periods.append(normalized)

    if not periods:
        raise DevotionalUpstreamError(
            "Devotional API response did not contain English devotional content."
        )

    # Keep Morning before Evening if both are present.
    period_rank = {"am": 0, "pm": 1}
    periods.sort(key=lambda p: period_rank.get(p["period"], 99))

    source_date = _clean_text(raw.get("date")) or None
    month_name = _clean_text(raw.get("month")) or target_date.strftime("%B")

    raw_day = raw.get("day")
    day_of_month: int | None
    try:
        day_of_month = int(raw_day) if raw_day is not None else target_date.day
    except (TypeError, ValueError):
        day_of_month = target_date.day

    top_title = _clean_text(raw.get("title")) or DEFAULT_SOURCE_NAME

    return {
        "date": target_date.isoformat(),
        "source_date": source_date,
        "month": month_name,
        "day": day_of_month,
        "language": "en",
        "title": top_title,
        "periods": periods,
        "source_api_url": source_api_url,
        "attribution": build_attribution(),
    }


async def _get_json(client: httpx.AsyncClient, url: str) -> dict[str, Any]:
    response = await client.get(url, headers=REQUEST_HEADERS)
    response.raise_for_status()
    data = response.json()
    if not isinstance(data, dict):
        raise DevotionalUpstreamError("Devotional API returned invalid JSON.")
    return data


async def fetch_daily_devotional(
    target_date: dt.date,
    *,
    api_url: str | None = None,
    timeout_seconds: float | None = None,
) -> dict[str, Any]:
    """Fetch and normalize the English daily devotional from Christ Himself.

    Calls the official ``/api/v1/today`` endpoint first. Because ``/api/v1/today``
    responds with a 302 redirect to ``/api/v1/devotionals/{MM-DD}.json``, the
    redirect host is validated against ``christhimself.com`` before following.
    If the configured timezone's calendar date differs from the redirected
    ``MM-DD``, the documented ``/api/v1/devotionals/{MM-DD}.json`` endpoint is
    requested so date rollovers stay accurate for the configured timezone.
    """

    base_url = _validate_api_url((api_url or settings.DEVOTIONAL_API_URL).strip())
    timeout = float(
        timeout_seconds
        if timeout_seconds is not None
        else settings.DEVOTIONAL_REQUEST_TIMEOUT_SECONDS
    )
    expected_mm_dd = target_date.strftime("%m-%d")

    try:
        async with httpx.AsyncClient(
            timeout=timeout,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            response = await client.get(base_url, headers=REQUEST_HEADERS)

            if response.status_code in {301, 302, 303, 307, 308}:
                location = response.headers.get("location")
                if not location:
                    raise DevotionalUpstreamError(
                        "Devotional API redirect did not include a Location header.",
                        status_code=response.status_code,
                    )
                resolved_url = _validate_api_url(urljoin(base_url, location))
                match = _DEVOTIONAL_PATH_DATE_RE.search(urlparse(resolved_url).path)
                if match and match.group(1) != expected_mm_dd:
                    resolved_url = _date_specific_url(base_url, target_date)

                raw_data = await _get_json(client, resolved_url)
                final_url = resolved_url
            else:
                response.raise_for_status()
                raw_data = response.json()
                final_url = base_url

                if (
                    isinstance(raw_data, dict)
                    and raw_data.get("date")
                    and not _payload_matches_mm_dd(raw_data, target_date)
                ):
                    date_url = _date_specific_url(base_url, target_date)
                    try:
                        raw_data = await _get_json(client, date_url)
                        final_url = date_url
                    except (httpx.HTTPError, ValueError, DevotionalUpstreamError):
                        logger.warning(
                            "Date-specific devotional fetch failed for %s; using /today payload.",
                            expected_mm_dd,
                        )

    except DevotionalUpstreamError:
        raise
    except httpx.TimeoutException as exc:
        raise DevotionalUpstreamError("Devotional API request timed out.") from exc
    except httpx.HTTPStatusError as exc:
        raise DevotionalUpstreamError(
            f"Devotional API returned HTTP {exc.response.status_code}.",
            status_code=exc.response.status_code,
        ) from exc
    except httpx.RequestError as exc:
        raise DevotionalUpstreamError("Unable to reach the devotional API.") from exc
    except ValueError as exc:
        raise DevotionalUpstreamError("Invalid JSON response from devotional API.") from exc

    return normalize_devotional_response(
        raw_data,
        target_date=target_date,
        source_api_url=final_url,
    )
