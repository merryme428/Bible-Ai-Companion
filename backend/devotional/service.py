"""Daily Devotional orchestration and daily caching service.

This service guarantees:
- English devotional content is fetched at most once per calendar day (in the
  configured timezone) from the official Christ Himself API.
- The fetched devotional is saved in the database and reused by all visitors.
- Date rollovers automatically fetch the next day's devotional.
- If the external API is temporarily unavailable, the most recent saved
  devotional remains accessible with a clear fallback notice.
- Zero AI providers (Gemini, Groq, OpenRouter, NVIDIA) are ever imported or
  invoked.
"""

from __future__ import annotations

import asyncio
import copy
import datetime as dt
import logging
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from backend import settings
from backend.devotional.client import (
    DevotionalUpstreamError,
    build_attribution,
    fetch_daily_devotional,
)
from backend.devotional.repository import (
    get_devotional_by_date,
    get_latest_devotional,
    save_devotional,
)

logger = logging.getLogger("sheeps.devotional")

_OFFSET_RE = re.compile(
    r"^(?:UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$",
    re.IGNORECASE,
)

# In-process daily cache keyed by (YYYY-MM-DD, language).
# Bounded to a few recent dates so memory never grows unbounded.
_MAX_MEMORY_ENTRIES = 7
_memory_cache: dict[tuple[str, str], dict[str, Any]] = {}
_fetch_lock = asyncio.Lock()


def clear_devotional_cache() -> None:
    """Clear the in-process daily devotional cache (used by tests)."""

    _memory_cache.clear()


def resolve_timezone(tz_name: str | None = None) -> tuple[dt.tzinfo, str]:
    """Resolve an IANA timezone name or fixed offset safely across OSes."""

    raw = (tz_name if tz_name is not None else settings.DEVOTIONAL_TIMEZONE).strip()
    if not raw or raw.upper() in {"UTC", "ETC/UTC", "Z", "GMT"}:
        return dt.timezone.utc, "UTC"

    match = _OFFSET_RE.fullmatch(raw)
    if match:
        sign = 1 if match.group(1) == "+" else -1
        hours = int(match.group(2))
        minutes = int(match.group(3) or "0")
        if hours <= 23 and minutes <= 59:
            offset = dt.timedelta(hours=hours, minutes=minutes) * sign
            label = f"UTC{match.group(1)}{hours:02d}:{minutes:02d}"
            return dt.timezone(offset, name=label), label

    try:
        return ZoneInfo(raw), raw
    except (ZoneInfoNotFoundError, ValueError):
        logger.warning(
            "Configured DEVOTIONAL_TIMEZONE %r is unavailable on this host; falling back to UTC.",
            raw,
        )
        return dt.timezone.utc, "UTC"


def get_current_devotional_datetime(
    tz_name: str | None = None,
) -> tuple[dt.datetime, str]:
    """Return the current datetime in the configured devotional timezone."""

    tz, label = resolve_timezone(tz_name)
    return dt.datetime.now(tz), label


def _default_period_for_time(now_dt: dt.datetime, periods: list[dict[str, Any]]) -> str:
    available = [
        p.get("period") for p in periods if isinstance(p, dict) and p.get("period")
    ]
    preferred = "pm" if now_dt.hour >= 12 else "am"
    if preferred in available:
        return preferred
    return available[0] if available else "am"


def _remember_in_memory(date_str: str, language: str, payload: dict[str, Any]) -> None:
    _memory_cache[(date_str, language)] = copy.deepcopy(payload)
    if len(_memory_cache) > _MAX_MEMORY_ENTRIES:
        oldest_key = sorted(_memory_cache.keys())[0]
        _memory_cache.pop(oldest_key, None)


def _latest_from_memory(language: str = "en") -> tuple[str, dict[str, Any]] | None:
    matching = [
        (date_str, payload)
        for (date_str, lang), payload in _memory_cache.items()
        if lang == language
    ]
    if not matching:
        return None
    matching.sort(key=lambda item: item[0], reverse=True)
    date_str, payload = matching[0]
    return date_str, copy.deepcopy(payload)


def _format_response(
    payload: dict[str, Any],
    *,
    requested_date: dt.date,
    now_dt: dt.datetime,
    timezone_label: str,
    cached: bool,
    cache_source: str,
    is_fallback: bool = False,
    fallback_notice: str | None = None,
) -> dict[str, Any]:
    periods = payload.get("periods") or []
    attribution = payload.get("attribution") or build_attribution()
    devotional_date = str(payload.get("date") or requested_date.isoformat())

    return {
        "status": "fallback" if is_fallback else "success",
        "devotional": {
            "date": devotional_date,
            "requested_date": requested_date.isoformat(),
            "source_date": payload.get("source_date"),
            "month": payload.get("month"),
            "day": payload.get("day"),
            "language": payload.get("language") or "en",
            "title": payload.get("title") or attribution.get("source_name"),
            "default_period": _default_period_for_time(now_dt, periods),
            "periods": periods,
        },
        "attribution": attribution,
        "meta": {
            "timezone": timezone_label,
            "cached": cached,
            "cache_source": cache_source,
            "is_fallback": is_fallback,
            "fallback_notice": fallback_notice,
        },
    }


def _safe_db_lookup_by_date(
    db: Session | None,
    target_date: dt.date,
    language: str,
) -> dict[str, Any] | None:
    if db is None:
        return None
    try:
        return get_devotional_by_date(db, target_date, language=language)
    except SQLAlchemyError as exc:
        logger.warning(
            "Unable to query daily_devotionals cache (%s); falling back to upstream fetch.",
            type(exc).__name__,
        )
        try:
            db.rollback()
        except SQLAlchemyError:
            pass
        return None


def _safe_db_lookup_latest(
    db: Session | None,
    language: str,
) -> dict[str, Any] | None:
    if db is None:
        return None
    try:
        return get_latest_devotional(db, language=language)
    except SQLAlchemyError as exc:
        logger.warning(
            "Unable to read fallback daily_devotionals record (%s).",
            type(exc).__name__,
        )
        try:
            db.rollback()
        except SQLAlchemyError:
            pass
        return None


def _safe_db_save(
    db: Session | None,
    target_date: dt.date,
    payload: dict[str, Any],
    language: str,
) -> dict[str, Any]:
    if db is None:
        return payload
    try:
        record = save_devotional(db, target_date, payload, language=language)
        return record.get("payload") or payload
    except SQLAlchemyError as exc:
        logger.warning(
            "Unable to persist daily devotional to database (%s); serving fetched response.",
            type(exc).__name__,
        )
        try:
            db.rollback()
        except SQLAlchemyError:
            pass
        return payload


async def get_today_devotional(
    db: Session | None,
    *,
    language: str = "en",
) -> dict[str, Any]:
    """Return today's English daily devotional with database + memory caching."""

    now_dt, tz_label = get_current_devotional_datetime()
    today = now_dt.date()
    today_iso = today.isoformat()
    cache_key = (today_iso, language)

    # 1. Fast in-process memory cache hit for today's date.
    cached_payload = _memory_cache.get(cache_key)
    if cached_payload is not None:
        return _format_response(
            copy.deepcopy(cached_payload),
            requested_date=today,
            now_dt=now_dt,
            timezone_label=tz_label,
            cached=True,
            cache_source="memory",
        )

    # 2. Database cache hit for today's date.
    db_record = _safe_db_lookup_by_date(db, today, language)
    if db_record is not None:
        payload = db_record["payload"]
        _remember_in_memory(today_iso, language, payload)
        return _format_response(
            copy.deepcopy(payload),
            requested_date=today,
            now_dt=now_dt,
            timezone_label=tz_label,
            cached=True,
            cache_source="database",
        )

    # 3. Single-flight fetch from Christ Himself API (once per day).
    async with _fetch_lock:
        # Re-check memory and database inside the lock to prevent duplicate fetches.
        cached_payload = _memory_cache.get(cache_key)
        if cached_payload is not None:
            return _format_response(
                copy.deepcopy(cached_payload),
                requested_date=today,
                now_dt=now_dt,
                timezone_label=tz_label,
                cached=True,
                cache_source="memory",
            )

        db_record = _safe_db_lookup_by_date(db, today, language)
        if db_record is not None:
            payload = db_record["payload"]
            _remember_in_memory(today_iso, language, payload)
            return _format_response(
                copy.deepcopy(payload),
                requested_date=today,
                now_dt=now_dt,
                timezone_label=tz_label,
                cached=True,
                cache_source="database",
            )

        try:
            fetched_payload = await fetch_daily_devotional(today)
        except DevotionalUpstreamError as exc:
            logger.warning("Christ Himself devotional API unavailable: %s", exc)

            # Fallback 1: Most recent previously saved devotional in the database.
            fallback_record = _safe_db_lookup_latest(db, language)
            if fallback_record is not None:
                fallback_payload = fallback_record["payload"]
                return _format_response(
                    copy.deepcopy(fallback_payload),
                    requested_date=today,
                    now_dt=now_dt,
                    timezone_label=tz_label,
                    cached=True,
                    cache_source="database_fallback",
                    is_fallback=True,
                    fallback_notice=(
                        "Today's devotional is temporarily unavailable from Christ Himself. "
                        "Showing the most recent saved devotional instead."
                    ),
                )

            # Fallback 2: Most recent devotional still in memory (if DB was unavailable).
            mem_fallback = _latest_from_memory(language)
            if mem_fallback is not None:
                _, fallback_payload = mem_fallback
                return _format_response(
                    fallback_payload,
                    requested_date=today,
                    now_dt=now_dt,
                    timezone_label=tz_label,
                    cached=True,
                    cache_source="memory_fallback",
                    is_fallback=True,
                    fallback_notice=(
                        "Today's devotional is temporarily unavailable from Christ Himself. "
                        "Showing the most recent saved devotional instead."
                    ),
                )

            raise HTTPException(
                status_code=503,
                detail=(
                    "Today's daily devotional is temporarily unavailable. "
                    "Please check back shortly."
                ),
            )

        persisted_payload = _safe_db_save(db, today, fetched_payload, language)
        _remember_in_memory(today_iso, language, persisted_payload)

        return _format_response(
            copy.deepcopy(persisted_payload),
            requested_date=today,
            now_dt=now_dt,
            timezone_label=tz_label,
            cached=False,
            cache_source="upstream",
        )
