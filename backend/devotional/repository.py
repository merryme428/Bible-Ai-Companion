"""Database persistence for cached daily devotionals."""

from __future__ import annotations

import datetime as dt
import json
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session


def _parse_payload(raw_payload: Any) -> dict[str, Any] | None:
    if isinstance(raw_payload, dict):
        return raw_payload
    if isinstance(raw_payload, (bytes, bytearray)):
        raw_payload = raw_payload.decode("utf-8", errors="replace")
    if isinstance(raw_payload, str):
        try:
            parsed = json.loads(raw_payload)
            return parsed if isinstance(parsed, dict) else None
        except ValueError:
            return None
    return None


def _row_to_record(row: Any) -> dict[str, Any] | None:
    if row is None:
        return None

    mapping = dict(row)
    payload = _parse_payload(mapping.get("payload"))
    if payload is None:
        return None

    devotional_date = mapping.get("devotional_date")
    if isinstance(devotional_date, dt.datetime):
        date_str = devotional_date.date().isoformat()
    elif isinstance(devotional_date, dt.date):
        date_str = devotional_date.isoformat()
    else:
        date_str = str(devotional_date or payload.get("date") or "")

    fetched_at = mapping.get("fetched_at")
    if isinstance(fetched_at, dt.datetime):
        fetched_at_str = fetched_at.isoformat()
    else:
        fetched_at_str = str(fetched_at) if fetched_at is not None else None

    return {
        "id": mapping.get("id"),
        "devotional_date": date_str,
        "language": mapping.get("language") or "en",
        "payload": payload,
        "fetched_at": fetched_at_str,
    }


def _extract_period_reference(payload: dict[str, Any], period_code: str) -> str | None:
    for period in payload.get("periods") or []:
        if isinstance(period, dict) and period.get("period") == period_code:
            theme = period.get("theme")
            if isinstance(theme, dict):
                ref = str(theme.get("reference") or "").strip()
                return ref[:120] or None
    return None


def get_devotional_by_date(
    db: Session,
    devotional_date: dt.date,
    language: str = "en",
) -> dict[str, Any] | None:
    """Return a cached devotional record for a specific calendar date."""

    result = db.execute(
        text(
            """
            SELECT
                id,
                devotional_date,
                language,
                payload,
                fetched_at
            FROM daily_devotionals
            WHERE devotional_date = :devotional_date
              AND language = :language
            LIMIT 1
            """
        ),
        {
            "devotional_date": devotional_date.isoformat(),
            "language": language,
        },
    )
    return _row_to_record(result.mappings().first())


def get_latest_devotional(
    db: Session,
    language: str = "en",
) -> dict[str, Any] | None:
    """Return the most recently saved devotional record for outage fallback."""

    result = db.execute(
        text(
            """
            SELECT
                id,
                devotional_date,
                language,
                payload,
                fetched_at
            FROM daily_devotionals
            WHERE language = :language
            ORDER BY devotional_date DESC, id DESC
            LIMIT 1
            """
        ),
        {"language": language},
    )
    return _row_to_record(result.mappings().first())


def save_devotional(
    db: Session,
    devotional_date: dt.date,
    payload: dict[str, Any],
    language: str = "en",
) -> dict[str, Any]:
    """Persist a daily devotional without creating duplicate records for a date."""

    attribution = payload.get("attribution") or {}
    source_name = str(attribution.get("source_name") or "Christ Himself")[:120]
    source_url = str(attribution.get("source_url") or "https://christhimself.com/")[:255]
    source_api_url = str(
        payload.get("source_api_url") or "https://christhimself.com/api/v1/today"
    )[:255]
    source_date = (
        str(payload.get("source_date"))[:20]
        if payload.get("source_date") is not None
        else None
    )
    month_name = (
        str(payload.get("month"))[:32]
        if payload.get("month") is not None
        else None
    )
    day_of_month = payload.get("day")
    try:
        day_int = int(day_of_month) if day_of_month is not None else devotional_date.day
    except (TypeError, ValueError):
        day_int = devotional_date.day

    morning_ref = _extract_period_reference(payload, "am")
    evening_ref = _extract_period_reference(payload, "pm")

    serialized_payload = json.dumps(payload, ensure_ascii=False)

    try:
        db.execute(
            text(
                """
                INSERT INTO daily_devotionals (
                    devotional_date,
                    language,
                    source_name,
                    source_url,
                    source_api_url,
                    source_date,
                    month_name,
                    day_of_month,
                    morning_reference,
                    evening_reference,
                    payload
                )
                VALUES (
                    :devotional_date,
                    :language,
                    :source_name,
                    :source_url,
                    :source_api_url,
                    :source_date,
                    :month_name,
                    :day_of_month,
                    :morning_reference,
                    :evening_reference,
                    :payload
                )
                """
            ),
            {
                "devotional_date": devotional_date.isoformat(),
                "language": language,
                "source_name": source_name,
                "source_url": source_url,
                "source_api_url": source_api_url,
                "source_date": source_date,
                "month_name": month_name,
                "day_of_month": day_int,
                "morning_reference": morning_ref,
                "evening_reference": evening_ref,
                "payload": serialized_payload,
            },
        )
        db.commit()
    except IntegrityError:
        # Another worker/request saved today's devotional concurrently.
        db.rollback()
        existing = get_devotional_by_date(db, devotional_date, language=language)
        if existing is not None:
            return existing
        raise

    saved = get_devotional_by_date(db, devotional_date, language=language)
    if saved is not None:
        return saved

    return {
        "id": None,
        "devotional_date": devotional_date.isoformat(),
        "language": language,
        "payload": payload,
        "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    }
