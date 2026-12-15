"""Tests for the Daily Devotional feature (Christ Himself API + daily caching).

Run from the project root with:

    .venv\\Scripts\\python.exe -m unittest backend.tests.test_daily_devotional -v
"""

from __future__ import annotations

import datetime as dt
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from backend.ai_providers import (
    gemini_provider,
    groq_provider,
    nvidia_provider,
    openrouter_provider,
)
from backend.devotional import client as devotional_client
from backend.devotional import repository as devotional_repository
from backend.devotional import service as devotional_service
from backend.main import app
from database.db_connection import get_db


def _sample_upstream_payload(
    *,
    date_str: str = "2026-12-15",
    month: str = "December",
    day: int = 15,
    am_ref: str = "Galatians 6:2",
    am_text: str = "Carry one another's burdens, and in this way you will fulfill the law of Christ.",
    pm_ref: str = "Matthew 21:28",
    pm_text: str = "Son, go and work today in the vineyard.",
) -> dict:
    """Build a realistic payload matching the verified Christ Himself API schema."""

    return {
        "date": date_str,
        "month": month,
        "day": day,
        "periods": [
            {
                "period": "am",
                "languages": {
                    "en": {
                        "theme": {
                            "reference": am_ref,
                            "text": am_text,
                        },
                        "summary": (
                            "Because Christ carried the ultimate burden of sin and death, "
                            "His compassion frees us to carry one another's burdens."
                        ),
                        "questions": {
                            "ramifications": "How does this change your understanding of serving others?",
                            "repentance": "Where do you resist weeping with those who weep?",
                            "rejoice": "How will you praise Christ for His compassion?",
                            "request": "What burden will you ask God to help you carry this week?",
                        },
                        "verses": [
                            {
                                "reference": "Philippians 2:4",
                                "text": "Each of you should look not only to your own interests, but also to the interests of others.",
                            },
                            {
                                "reference": "Romans 12:15",
                                "text": "Rejoice with those who rejoice; weep with those who weep.",
                            },
                        ],
                    },
                    "pt": {
                        "theme": {
                            "reference": "Gálatas 6:2",
                            "text": "Levem os fardos pesados uns dos outros.",
                        },
                        "summary": "Texto em português que não deve aparecer.",
                    },
                },
                "audio": {
                    "en": "https://pub-79819191c36748e791dc15dad20d76c4.r2.dev/en/12-15-am-v2.mp3?v=3",
                    "pt": "https://pub-79819191c36748e791dc15dad20d76c4.r2.dev/pt/12-15-am-v2.mp3?v=3",
                },
            },
            {
                "period": "pm",
                "languages": {
                    "en": {
                        "theme": {
                            "reference": pm_ref,
                            "text": pm_text,
                        },
                        "summary": (
                            "Because you are a child and heir, your obedience flows from "
                            "belonging rather than fear."
                        ),
                        "questions": {
                            "ramifications": "How does this shape your view of being God's child?",
                            "repentance": "Where have you served out of fear instead of love?",
                            "rejoice": "How will you thank your Father today?",
                            "request": "What work can you surrender to God tonight?",
                        },
                        "verses": [
                            {
                                "reference": "Galatians 4:7",
                                "text": "So you are no longer a slave, but a son; and since you are a son, you are also an heir through God.",
                            },
                        ],
                    },
                },
                "audio": {
                    "en": "https://pub-79819191c36748e791dc15dad20d76c4.r2.dev/en/12-15-pm-v2.mp3?v=3",
                },
            },
        ],
    }


def _create_sqlite_session_factory():
    """Create an in-memory SQLite database matching the daily_devotionals table."""

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE daily_devotionals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    devotional_date DATE NOT NULL,
                    language VARCHAR(10) NOT NULL DEFAULT 'en',
                    source_name VARCHAR(120) NOT NULL DEFAULT 'Christ Himself',
                    source_url VARCHAR(255) NOT NULL DEFAULT 'https://christhimself.com/',
                    source_api_url VARCHAR(255) NOT NULL DEFAULT 'https://christhimself.com/api/v1/today',
                    source_date VARCHAR(20) NULL,
                    month_name VARCHAR(32) NULL,
                    day_of_month INTEGER NULL,
                    morning_reference VARCHAR(120) NULL,
                    evening_reference VARCHAR(120) NULL,
                    payload TEXT NOT NULL,
                    fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (devotional_date, language)
                )
                """
            )
        )
    return engine, sessionmaker(autocommit=False, autoflush=False, bind=engine)


class DailyDevotionalClientTests(unittest.IsolatedAsyncioTestCase):

    async def test_follows_official_today_redirect_and_normalizes_english_only(self):
        requested_urls: list[str] = []
        raw_payload = _sample_upstream_payload()

        def handler(request: httpx.Request) -> httpx.Response:
            requested_urls.append(str(request.url))
            if request.url.path == "/api/v1/today":
                return httpx.Response(
                    302,
                    headers={"Location": "https://christhimself.com/api/v1/devotionals/12-15.json"},
                )
            if request.url.path == "/api/v1/devotionals/12-15.json":
                return httpx.Response(200, json=raw_payload)
            return httpx.Response(404)

        real_client = httpx.AsyncClient
        transport = httpx.MockTransport(handler)
        with patch(
            "backend.devotional.client.httpx.AsyncClient",
            side_effect=lambda *args, **kwargs: real_client(
                transport=transport,
                follow_redirects=False,
            ),
        ):
            normalized = await devotional_client.fetch_daily_devotional(
                dt.date(2026, 12, 15)
            )

        self.assertEqual(
            requested_urls,
            [
                "https://christhimself.com/api/v1/today",
                "https://christhimself.com/api/v1/devotionals/12-15.json",
            ],
        )
        self.assertEqual(normalized["language"], "en")
        self.assertEqual(normalized["date"], "2026-12-15")
        self.assertEqual(len(normalized["periods"]), 2)
        self.assertEqual(normalized["periods"][0]["period"], "am")
        self.assertEqual(normalized["periods"][0]["label"], "Morning")
        self.assertEqual(normalized["periods"][0]["theme"]["reference"], "Galatians 6:2")
        self.assertEqual(len(normalized["periods"][0]["verses"]), 2)
        self.assertEqual(len(normalized["periods"][0]["questions"]), 4)
        self.assertEqual(normalized["periods"][1]["period"], "pm")
        self.assertEqual(normalized["periods"][1]["label"], "Evening")
        self.assertEqual(normalized["attribution"]["license_name"], "CC BY-NC-SA 4.0")
        self.assertEqual(normalized["attribution"]["author"], "Steve Moitozo")
        # Ensure non-English content is never leaked into the English payload.
        self.assertNotIn("português", str(normalized))

    async def test_timezone_rollover_requests_target_mm_dd_endpoint(self):
        requested_urls: list[str] = []
        dec16_payload = _sample_upstream_payload(
            date_str="2026-12-16",
            month="December",
            day=16,
            am_ref="Psalm 23:1",
            am_text="The LORD is my shepherd; I shall not want.",
        )

        def handler(request: httpx.Request) -> httpx.Response:
            requested_urls.append(str(request.url))
            if request.url.path == "/api/v1/today":
                # Upstream clock is still on Dec 15 while configured timezone is Dec 16.
                return httpx.Response(
                    302,
                    headers={"Location": "https://christhimself.com/api/v1/devotionals/12-15.json"},
                )
            if request.url.path == "/api/v1/devotionals/12-16.json":
                return httpx.Response(200, json=dec16_payload)
            return httpx.Response(404)

        real_client = httpx.AsyncClient
        transport = httpx.MockTransport(handler)
        with patch(
            "backend.devotional.client.httpx.AsyncClient",
            side_effect=lambda *args, **kwargs: real_client(
                transport=transport,
                follow_redirects=False,
            ),
        ):
            normalized = await devotional_client.fetch_daily_devotional(
                dt.date(2026, 12, 16)
            )

        self.assertEqual(
            requested_urls,
            [
                "https://christhimself.com/api/v1/today",
                "https://christhimself.com/api/v1/devotionals/12-16.json",
            ],
        )
        self.assertEqual(normalized["date"], "2026-12-16")
        self.assertEqual(normalized["periods"][0]["theme"]["reference"], "Psalm 23:1")

    async def test_rejects_untrusted_redirect_host(self):
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                302,
                headers={"Location": "https://evil.example.com/steal"},
            )

        real_client = httpx.AsyncClient
        transport = httpx.MockTransport(handler)
        with patch(
            "backend.devotional.client.httpx.AsyncClient",
            side_effect=lambda *args, **kwargs: real_client(
                transport=transport,
                follow_redirects=False,
            ),
        ):
            with self.assertRaises(devotional_client.DevotionalUpstreamError):
                await devotional_client.fetch_daily_devotional(dt.date(2026, 12, 15))

    def test_handles_missing_optional_fields_gracefully(self):
        minimal = {
            "date": "2026-12-15",
            "periods": [
                {
                    "period": "am",
                    "languages": {
                        "en": {
                            "theme": {
                                "reference": "John 1:1",
                                "text": "In the beginning was the Word.",
                            },
                            "summary": "Christ is the eternal Word.",
                        }
                    },
                }
            ],
        }

        normalized = devotional_client.normalize_devotional_response(
            minimal,
            target_date=dt.date(2026, 12, 15),
            source_api_url="https://christhimself.com/api/v1/today",
        )
        self.assertEqual(len(normalized["periods"]), 1)
        self.assertEqual(normalized["periods"][0]["verses"], [])
        self.assertEqual(normalized["periods"][0]["questions"], [])
        self.assertIsNone(normalized["periods"][0]["audio_url"])


class DailyDevotionalApiAndCachingTests(unittest.TestCase):

    def setUp(self):
        devotional_service.clear_devotional_cache()
        self.engine, self.SessionTesting = _create_sqlite_session_factory()

        def override_get_db():
            db = self.SessionTesting()
            try:
                yield db
            finally:
                db.close()

        app.dependency_overrides[get_db] = override_get_db
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        app.dependency_overrides.pop(get_db, None)
        devotional_service.clear_devotional_cache()
        self.engine.dispose()

    def _row_count(self) -> int:
        with self.SessionTesting() as db:
            return int(db.execute(text("SELECT COUNT(*) FROM daily_devotionals")).scalar())

    def test_daily_caching_reuses_saved_devotional_and_avoids_repeat_api_calls(self):
        upstream_calls = 0

        async def fake_fetch(target_date: dt.date, **_kwargs):
            nonlocal upstream_calls
            upstream_calls += 1
            return devotional_client.normalize_devotional_response(
                _sample_upstream_payload(date_str=target_date.isoformat()),
                target_date=target_date,
                source_api_url="https://christhimself.com/api/v1/today",
            )

        fixed_now = (dt.datetime(2026, 12, 15, 9, 30, tzinfo=dt.timezone.utc), "UTC")

        with (
            patch("backend.devotional.service.fetch_daily_devotional", new=fake_fetch),
            patch(
                "backend.devotional.service.get_current_devotional_datetime",
                return_value=fixed_now,
            ),
            TestClient(app) as client,
        ):
            # 1. First visitor triggers exactly one upstream API fetch and saves to DB.
            first = client.get("/api/devotional/today")
            self.assertEqual(first.status_code, 200)
            self.assertEqual(upstream_calls, 1)
            self.assertEqual(self._row_count(), 1)
            first_json = first.json()
            self.assertFalse(first_json["meta"]["cached"])
            self.assertEqual(first_json["meta"]["cache_source"], "upstream")
            self.assertEqual(first_json["devotional"]["default_period"], "am")
            self.assertEqual(first_json["devotional"]["language"], "en")

            # 2. Reopening homepage hits memory cache (still only 1 upstream call).
            second = client.get("/api/devotional/today")
            self.assertEqual(second.status_code, 200)
            self.assertEqual(upstream_calls, 1)
            self.assertTrue(second.json()["meta"]["cached"])
            self.assertEqual(second.json()["meta"]["cache_source"], "memory")

            # 3. Different user / restart (memory cleared) reads from database, not API.
            devotional_service.clear_devotional_cache()
            third = client.get(
                "/api/devotional/today",
                headers={"Authorization": "Bearer simulated-registered-user"},
            )
            self.assertEqual(third.status_code, 200)
            self.assertEqual(upstream_calls, 1)
            self.assertTrue(third.json()["meta"]["cached"])
            self.assertEqual(third.json()["meta"]["cache_source"], "database")
            self.assertEqual(
                first_json["devotional"]["periods"],
                third.json()["devotional"]["periods"],
            )
            self.assertEqual(self._row_count(), 1)

    def test_date_change_automatically_fetches_next_devotional(self):
        fetched_dates: list[str] = []

        async def fake_fetch(target_date: dt.date, **_kwargs):
            fetched_dates.append(target_date.isoformat())
            ref = "Galatians 6:2" if target_date.day == 15 else "Psalm 23:1"
            return devotional_client.normalize_devotional_response(
                _sample_upstream_payload(
                    date_str=target_date.isoformat(),
                    day=target_date.day,
                    am_ref=ref,
                ),
                target_date=target_date,
                source_api_url="https://christhimself.com/api/v1/today",
            )

        day1 = (dt.datetime(2026, 12, 15, 8, 0, tzinfo=dt.timezone.utc), "UTC")
        day2 = (dt.datetime(2026, 12, 16, 14, 0, tzinfo=dt.timezone.utc), "UTC")

        with (
            patch("backend.devotional.service.fetch_daily_devotional", new=fake_fetch),
            TestClient(app) as client,
        ):
            with patch(
                "backend.devotional.service.get_current_devotional_datetime",
                return_value=day1,
            ):
                res1 = client.get("/api/devotional/today")
            with patch(
                "backend.devotional.service.get_current_devotional_datetime",
                return_value=day2,
            ):
                res2 = client.get("/api/devotional/today")

        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(fetched_dates, ["2026-12-15", "2026-12-16"])
        self.assertEqual(self._row_count(), 2)
        self.assertEqual(
            res1.json()["devotional"]["periods"][0]["theme"]["reference"],
            "Galatians 6:2",
        )
        self.assertEqual(
            res2.json()["devotional"]["periods"][0]["theme"]["reference"],
            "Psalm 23:1",
        )
        self.assertEqual(res2.json()["devotional"]["default_period"], "pm")

    def test_saved_devotional_remains_accessible_when_api_is_unavailable(self):
        async def fetch_day1(target_date: dt.date, **_kwargs):
            return devotional_client.normalize_devotional_response(
                _sample_upstream_payload(date_str=target_date.isoformat()),
                target_date=target_date,
                source_api_url="https://christhimself.com/api/v1/today",
            )

        async def failing_fetch(target_date: dt.date, **_kwargs):
            raise devotional_client.DevotionalUpstreamError("Upstream timeout")

        day1 = (dt.datetime(2026, 12, 15, 9, 0, tzinfo=dt.timezone.utc), "UTC")
        day2 = (dt.datetime(2026, 12, 16, 9, 0, tzinfo=dt.timezone.utc), "UTC")

        with TestClient(app) as client:
            with (
                patch("backend.devotional.service.fetch_daily_devotional", new=fetch_day1),
                patch(
                    "backend.devotional.service.get_current_devotional_datetime",
                    return_value=day1,
                ),
            ):
                ok = client.get("/api/devotional/today")
                self.assertEqual(ok.status_code, 200)

            # Next day: upstream API goes down. Previously saved devotional is served.
            devotional_service.clear_devotional_cache()
            with (
                patch(
                    "backend.devotional.service.fetch_daily_devotional",
                    new=failing_fetch,
                ),
                patch(
                    "backend.devotional.service.get_current_devotional_datetime",
                    return_value=day2,
                ),
            ):
                fallback = client.get("/api/devotional/today")

        self.assertEqual(fallback.status_code, 200)
        body = fallback.json()
        self.assertEqual(body["status"], "fallback")
        self.assertTrue(body["meta"]["is_fallback"])
        self.assertEqual(body["meta"]["cache_source"], "database_fallback")
        self.assertIn("temporarily unavailable", body["meta"]["fallback_notice"].lower())
        self.assertEqual(body["devotional"]["date"], "2026-12-15")

    def test_api_unavailable_with_empty_database_returns_clean_503(self):
        async def failing_fetch(target_date: dt.date, **_kwargs):
            raise devotional_client.DevotionalUpstreamError("Connection refused")

        with (
            patch(
                "backend.devotional.service.fetch_daily_devotional",
                new=failing_fetch,
            ),
            TestClient(app) as client,
        ):
            response = client.get("/api/devotional/today")

        self.assertEqual(response.status_code, 503)
        self.assertIn("temporarily unavailable", response.json()["detail"].lower())

    def test_duplicate_database_insert_is_prevented(self):
        payload = devotional_client.normalize_devotional_response(
            _sample_upstream_payload(),
            target_date=dt.date(2026, 12, 15),
            source_api_url="https://christhimself.com/api/v1/today",
        )
        with self.SessionTesting() as db:
            devotional_repository.save_devotional(db, dt.date(2026, 12, 15), payload)
            devotional_repository.save_devotional(db, dt.date(2026, 12, 15), payload)

        self.assertEqual(self._row_count(), 1)

    def test_no_ai_providers_are_ever_called(self):
        async def fake_fetch(target_date: dt.date, **_kwargs):
            return devotional_client.normalize_devotional_response(
                _sample_upstream_payload(date_str=target_date.isoformat()),
                target_date=target_date,
                source_api_url="https://christhimself.com/api/v1/today",
            )

        gemini = AsyncMock()
        groq = AsyncMock()
        openrouter = AsyncMock()
        nvidia = AsyncMock()

        with (
            patch("backend.devotional.service.fetch_daily_devotional", new=fake_fetch),
            patch.object(gemini_provider, "generate", new=gemini),
            patch.object(groq_provider, "generate", new=groq),
            patch.object(openrouter_provider, "generate", new=openrouter),
            patch.object(nvidia_provider, "generate", new=nvidia),
            TestClient(app) as client,
        ):
            r1 = client.get("/api/devotional/today")
            r2 = client.get("/api/devotional/today")

        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 200)
        gemini.assert_not_called()
        groq.assert_not_called()
        openrouter.assert_not_called()
        nvidia.assert_not_called()

    def test_timezone_resolution_supports_utc_offsets_and_safe_fallback(self):
        tz_utc, label_utc = devotional_service.resolve_timezone("UTC")
        self.assertEqual(tz_utc, dt.timezone.utc)
        self.assertEqual(label_utc, "UTC")

        tz_pht, label_pht = devotional_service.resolve_timezone("+08:00")
        self.assertEqual(tz_pht.utcoffset(None), dt.timedelta(hours=8))
        self.assertEqual(label_pht, "UTC+08:00")

        tz_bad, label_bad = devotional_service.resolve_timezone("Not/A_Real_Zone")
        self.assertEqual(tz_bad, dt.timezone.utc)
        self.assertEqual(label_bad, "UTC")


if __name__ == "__main__":
    unittest.main()
