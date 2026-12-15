"""Tests for multi-translation Bible retrieval and license handling.

All upstream API responses are mocked. Run from the project root with:

    .venv\\Scripts\\python.exe -m unittest backend.tests.test_bible_translations -v
"""

from __future__ import annotations

import copy
import unittest
from contextlib import contextmanager
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend import ai_service, bible_api
from backend.ai_providers import (
    gemini_provider,
    groq_provider,
    nvidia_provider,
    openrouter_provider,
)
from backend.ai_providers.errors import AIServiceError
from backend.bible_api import (
    clear_bible_cache,
    fetch_bible_chapter,
    fetch_bible_data,
    get_available_translations,
    require_translation,
)
from backend.bookmarks.schemas import BookmarkCreate
from backend.highlights.schemas import HighlightCreate
from backend.main import app
from backend.notes.schemas import NoteCreate
from backend.reading_history.schemas import ReadingRecord
from backend.scripture.context import build_chat_scripture_context
from backend.scripture.retrieval import (
    clear_chapter_cache,
    get_scripture_context,
)
from backend.scripture.validation import (
    append_validation_note,
    validate_answer_references,
)


def _catalog_entry(
    translation_id: str,
    name: str,
    short_name: str,
    language: str = "eng",
    language_name: str = "English",
    license_info: dict | None = None,
    license_url: str = "https://example.org/license",
) -> dict:
    return {
        "id": translation_id,
        "name": name,
        "englishName": name,
        "shortName": short_name,
        "language": language,
        "languageName": language_name,
        "languageEnglishName": language_name,
        "textDirection": "ltr",
        "website": "https://example.org",
        "licenseUrl": license_url,
        "license": license_info
        if license_info is not None
        else {
            "attribution": "not-required",
            "commercialUse": "allowed",
            "derivatives": "allowed",
            "copyleft": False,
            "publicDomain": True,
        },
        "numberOfBooks": 66,
    }


CATALOG = {
    "translations": [
        _catalog_entry(
            "eng_kjv",
            "King James (Authorized) Version",
            "KJAV",
            license_url="https://ebible.org/Scriptures/details.php?id=eng-kjv2006",
        ),
        _catalog_entry(
            "BSB",
            "Berean Standard Bible",
            "BSB",
        ),
        _catalog_entry(
            "eng_attrib",
            "Attribution Required Bible",
            "ARB",
            license_info={
                "attribution": "required",
                "commercialUse": "allowed",
                "derivatives": "allowed",
                "copyleft": True,
                "publicDomain": False,
            },
        ),
        _catalog_entry(
            "spa_test",
            "Biblia de Prueba",
            "BTP",
            language="spa",
            language_name="Spanish",
            license_info={
                "attribution": "required",
                "commercialUse": "allowed",
                "derivatives": "allowed",
                "copyleft": False,
                "publicDomain": False,
            },
        ),
        _catalog_entry(
            "eng_no_derivatives",
            "Restricted Bible",
            "RST",
            license_info={
                "attribution": "required",
                "commercialUse": "allowed",
                "derivatives": "not-allowed",
                "copyleft": False,
                "publicDomain": False,
            },
        ),
        _catalog_entry(
            "eng_no_commercial",
            "Non Commercial Bible",
            "NCM",
            license_info={
                "attribution": "required",
                "commercialUse": "not-allowed",
                "derivatives": "allowed",
                "copyleft": False,
                "publicDomain": False,
            },
        ),
        _catalog_entry(
            "eng_no_license",
            "Missing License Bible",
            "MLB",
            license_info=None,
        ),
    ]
}

# Give the missing-license entry an explicit null license.
CATALOG["translations"][-1]["license"] = None

VERSES = {
    "eng_kjv": {
        16: "For God so loved the world, that he gave his only begotten Son.",
    },
    "BSB": {
        16: "For God so loved the world that he gave his one and only Son.",
    },
    "eng_attrib": {
        16: "Attribution translation verse sixteen.",
    },
    "spa_test": {
        16: "Porque de tal manera amó Dios al mundo.",
    },
}

BOOKS = {
    "eng_kjv": {
        "books": [
            {"id": "JHN", "name": "John", "commonName": "John", "numberOfChapters": 21, "order": 43},
            {"id": "ROM", "name": "Romans", "commonName": "Romans", "numberOfChapters": 16, "order": 45},
        ]
    },
    "BSB": {
        "books": [
            {"id": "JHN", "name": "John", "commonName": "John", "numberOfChapters": 21, "order": 43},
            {"id": "ROM", "name": "Romans", "commonName": "Romans", "numberOfChapters": 16, "order": 45},
        ]
    },
}


def _chapter_payload(translation_id: str, book: str, chapter: int, simple: bool) -> dict:
    if book == "JHN" and chapter == 3:
        text = VERSES.get(translation_id, VERSES["eng_kjv"])[16]
        if simple:
            content = [
                {"type": "verse", "number": 16, "text": text},
                {"type": "verse", "number": 17, "text": f"Verse 17 of {translation_id}."},
            ]
        else:
            content = [
                {"type": "verse", "number": 16, "content": [text]},
                {"type": "verse", "number": 17, "content": [f"Verse 17 of {translation_id}."]},
            ]
        return {
            "translation": {"id": translation_id},
            "book": {"id": book},
            "chapter": {"number": chapter, "content": content},
        }

    if book == "ROM" and chapter == 8:
        text = f"Romans 8:1 text from {translation_id}."
        return {
            "translation": {"id": translation_id},
            "book": {"id": book},
            "chapter": {
                "number": chapter,
                "content": [{"type": "verse", "number": 1, "text": text}],
            },
        }

    raise HTTPException(status_code=404, detail="Bible book or chapter not found.")


async def fake_fetch_bible_data(
    translation_or_endpoint: str,
    book: str | None = None,
    chapter: int | None = None,
    *,
    simple: bool = False,
):
    if book is None and chapter is None:
        endpoint = str(translation_or_endpoint).lstrip("/")
        if endpoint == "available_translations.json":
            return copy.deepcopy(CATALOG)
        translation_id = endpoint.split("/")[0]
        if endpoint.endswith("/books.json"):
            if translation_id in BOOKS:
                return copy.deepcopy(BOOKS[translation_id])
            raise HTTPException(status_code=404, detail="Bible book or chapter not found.")
        raise HTTPException(status_code=404, detail="Bible book or chapter not found.")

    if translation_or_endpoint in VERSES or translation_or_endpoint in {"eng_attrib", "spa_test"}:
        return _chapter_payload(
            str(translation_or_endpoint),
            str(book),
            int(chapter),
            simple,
        )

    raise HTTPException(status_code=404, detail="Bible translation not found.")


@contextmanager
def mocked_bible_api():
    with (
        patch("backend.bible_api.fetch_bible_data", new=fake_fetch_bible_data),
        patch("backend.scripture.retrieval.fetch_bible_data", new=fake_fetch_bible_data),
    ):
        yield


class BibleTranslationApiTests(unittest.TestCase):

    def setUp(self):
        clear_bible_cache()
        clear_chapter_cache()
        self.addCleanup(clear_bible_cache)
        self.addCleanup(clear_chapter_cache)

    def test_translation_catalog_filters_licenses_and_includes_metadata(self):
        with mocked_bible_api():
            with TestClient(app) as client:
                response = client.get("/api/bible/translations")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        ids = {item["id"] for item in payload["translations"]}
        self.assertEqual(payload["default"], "eng_kjv")
        self.assertIn("eng_kjv", ids)
        self.assertIn("BSB", ids)
        self.assertIn("eng_attrib", ids)
        self.assertIn("spa_test", ids)
        self.assertNotIn("eng_no_derivatives", ids)
        self.assertNotIn("eng_no_commercial", ids)
        self.assertNotIn("eng_no_license", ids)

        by_id = {item["id"]: item for item in payload["translations"]}
        self.assertEqual(by_id["BSB"]["name"], "Berean Standard Bible")
        self.assertEqual(by_id["BSB"]["shortName"], "BSB")
        self.assertEqual(by_id["BSB"]["language"], "eng")
        self.assertTrue(by_id["BSB"]["license"]["publicDomain"])
        self.assertTrue(by_id["eng_attrib"]["attributionRequired"])
        self.assertEqual(by_id["eng_attrib"]["attributionText"], "Attribution Required Bible (ARB)")

    def test_kjv_and_other_translation_chapter_routes(self):
        with mocked_bible_api():
            with TestClient(app) as client:
                kjv = client.get("/api/bible/JHN/3?translation=eng_kjv")
                bsb = client.get("/api/bible/JHN/3?translation=BSB")
                bsb_romans = client.get("/api/bible/ROM/8?translation=BSB")
                bsb_books = client.get("/api/bible/books?translation=BSB")
                kjv_simple = client.get("/api/bible/JHN/3?translation=eng_kjv&simple=true")

        self.assertEqual(kjv.status_code, 200)
        self.assertEqual(bsb.status_code, 200)
        self.assertEqual(bsb_romans.status_code, 200)
        self.assertEqual(bsb_books.status_code, 200)
        self.assertEqual(kjv_simple.status_code, 200)
        self.assertEqual(kjv.json()["chapter"]["content"][0]["content"][0], VERSES["eng_kjv"][16])
        self.assertEqual(bsb.json()["chapter"]["content"][0]["content"][0], VERSES["BSB"][16])
        self.assertIn("BSB", bsb_romans.json()["chapter"]["content"][0]["text"])
        self.assertEqual(bsb_books.json()["translation"]["id"], "BSB")
        self.assertEqual(kjv_simple.json()["chapter"]["content"][0]["text"], VERSES["eng_kjv"][16])

    def test_invalid_and_restricted_translations_are_rejected(self):
        with mocked_bible_api():
            with TestClient(app) as client:
                malformed = client.get("/api/bible/JHN/3?translation=bad translation!")
                unknown = client.get("/api/bible/JHN/3?translation=NOT_REAL")
                restricted = client.get("/api/bible/JHN/3?translation=eng_no_derivatives")
                no_commercial = client.get("/api/bible/JHN/3?translation=eng_no_commercial")

        self.assertEqual(malformed.status_code, 400)
        self.assertEqual(unknown.status_code, 404)
        self.assertEqual(restricted.status_code, 403)
        self.assertEqual(no_commercial.status_code, 403)

    def test_unknown_translation_is_not_replaced_with_kjv(self):
        import asyncio

        with mocked_bible_api():
            with self.assertRaises(HTTPException) as raised:
                asyncio.run(fetch_bible_chapter("NOT_REAL", "JHN", 3))

        self.assertEqual(raised.exception.status_code, 404)

    def test_catalog_availability_failure_maps_to_safe_error(self):
        async def failing_fetch(*_args, **_kwargs):
            raise HTTPException(status_code=503, detail="Unable to connect to Bible API.")

        with patch("backend.bible_api.fetch_bible_data", new=failing_fetch):
            with TestClient(app) as client:
                response = client.get("/api/bible/translations")

        self.assertEqual(response.status_code, 503)
        self.assertIn("Unable to connect", response.json()["detail"])

    def test_chapter_api_failure_does_not_crash(self):
        async def failing_fetch(translation_or_endpoint, book=None, chapter=None, *, simple=False):
            if book is None and chapter is None:
                return copy.deepcopy(CATALOG)
            raise HTTPException(status_code=504, detail="Bible API request timed out.")

        with patch("backend.bible_api.fetch_bible_data", new=failing_fetch):
            with TestClient(app) as client:
                response = client.get("/api/bible/JHN/3?translation=BSB")

        self.assertEqual(response.status_code, 504)

    def test_network_error_mapping_in_fetch_bible_data(self):
        import asyncio

        async def run_with_handler(handler):
            real_client = httpx.AsyncClient
            transport = httpx.MockTransport(handler)
            with patch(
                "backend.bible_api.httpx.AsyncClient",
                side_effect=lambda *args, **kwargs: real_client(transport=transport),
            ):
                await fetch_bible_data("eng_kjv", "JHN", 3)

        def check(handler, expected_status):
            with self.assertRaises(HTTPException) as raised:
                asyncio.run(run_with_handler(handler))
            self.assertEqual(raised.exception.status_code, expected_status)

        check(lambda request: httpx.Response(404), 404)
        check(lambda request: httpx.Response(500), 502)

        def raise_timeout(request):
            raise httpx.ReadTimeout("timeout", request=request)

        def raise_connect(request):
            raise httpx.ConnectError("down", request=request)

        check(raise_timeout, 504)
        check(raise_connect, 503)
        check(lambda request: httpx.Response(200, content=b"not json"), 502)


class MultiTranslationRetrievalTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        clear_bible_cache()
        clear_chapter_cache()
        self.addCleanup(clear_bible_cache)
        self.addCleanup(clear_chapter_cache)

    async def test_retrieve_kjv_passage(self):
        with mocked_bible_api():
            context = await get_scripture_context("JHN", 3, verse=16)

        self.assertEqual(context["translation"], "KJV")
        self.assertEqual(context["translation_id"], "eng_kjv")
        self.assertEqual(context["verses"][0]["text"], VERSES["eng_kjv"][16])

    async def test_retrieve_other_translation_passage(self):
        with mocked_bible_api():
            context = await get_scripture_context(
                "JHN", 3, verse=16, translation="BSB"
            )

        self.assertEqual(context["translation"], "BSB")
        self.assertEqual(context["translation_id"], "BSB")
        self.assertEqual(context["translation_name"], "Berean Standard Bible")
        self.assertEqual(context["verses"][0]["text"], VERSES["BSB"][16])

    async def test_switch_translation_same_chapter_and_navigate(self):
        with mocked_bible_api():
            kjv = await get_scripture_context("JHN", 3, verse=16, translation="eng_kjv")
            bsb = await get_scripture_context("JHN", 3, verse=16, translation="BSB")
            next_chapter = await get_scripture_context("ROM", 8, verse=1, translation="BSB")

        self.assertNotEqual(kjv["scripture_text"], bsb["scripture_text"])
        self.assertEqual(bsb["verses"][0]["text"], VERSES["BSB"][16])
        self.assertIn("BSB", next_chapter["scripture_text"])

    async def test_cache_key_includes_translation(self):
        with mocked_bible_api():
            self.assertIn(
                VERSES["eng_kjv"][16],
                (await get_scripture_context("JHN", 3, verse=16, translation="eng_kjv"))["scripture_text"],
            )
            self.assertIn(
                VERSES["BSB"][16],
                (await get_scripture_context("JHN", 3, verse=16, translation="BSB"))["scripture_text"],
            )
            self.assertIn(
                VERSES["eng_kjv"][16],
                (await get_scripture_context("JHN", 3, verse=16, translation="eng_kjv"))["scripture_text"],
            )

    async def test_restricted_translation_never_reaches_ai_context(self):
        with mocked_bible_api():
            with self.assertRaises(HTTPException) as raised:
                await get_scripture_context(
                    "JHN", 3, verse=16, translation="eng_no_derivatives"
                )
            contexts = await build_chat_scripture_context(
                "Explain John 3:16",
                translation="eng_no_derivatives",
            )

        self.assertEqual(raised.exception.status_code, 403)
        self.assertEqual(contexts, [])

    async def test_prompt_identifies_non_kjv_translation(self):
        with mocked_bible_api():
            context = await get_scripture_context(
                "JHN", 3, verse=16, translation="BSB"
            )

        instruction = ai_service.build_chat_system_instruction([context])

        self.assertIn("APP-PROVIDED SCRIPTURE", instruction)
        self.assertIn("[John 3:16 - BSB]", instruction)
        self.assertIn(VERSES["BSB"][16], instruction)
        self.assertIn("Berean Standard Bible", instruction)
        self.assertNotIn("[John 3:16 - KJV]", instruction)
        self.assertIn("Never label a passage as KJV unless", instruction)
        self.assertIn("SCRIPTURE-BASED RESEARCH AND INTERPRETATION", instruction)
        self.assertIn("BIBLICAL CONTEXT AND INTERPRETATION", instruction)

    async def test_attribution_required_translation_prompt_includes_attribution(self):
        with mocked_bible_api():
            context = await get_scripture_context(
                "JHN", 3, verse=16, translation="eng_attrib"
            )

        self.assertTrue(context["attribution_required"])
        self.assertEqual(context["translation_attribution"], "Attribution Required Bible (ARB)")
        instruction = ai_service.build_chat_system_instruction([context])
        self.assertIn("Attribution required: Attribution Required Bible (ARB).", instruction)

    async def test_followup_does_not_reuse_context_from_other_translation(self):
        with mocked_bible_api():
            kjv_contexts = await build_chat_scripture_context(
                "Explain John 3:16",
                translation="eng_kjv",
            )
            bsb_followup = await build_chat_scripture_context(
                "Explain that verse more",
                kjv_contexts,
                translation="BSB",
            )

        self.assertEqual(kjv_contexts[0]["translation_id"], "eng_kjv")
        self.assertEqual(bsb_followup[0]["translation_id"], "BSB")
        self.assertEqual(bsb_followup[0]["verses"][0]["text"], VERSES["BSB"][16])

    async def test_validation_uses_selected_translation(self):
        with mocked_bible_api():
            await get_scripture_context("JHN", 3, verse=16, translation="BSB")
            validation = validate_answer_references(
                "See John 3:16 and John 3:99.",
                translation="BSB",
            )
            note = append_validation_note("Answer.", validation, "BSB")

        self.assertTrue(validation["invalid_references"])
        self.assertIn("BSB text", note)


class MultiProviderConsistencyTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        clear_bible_cache()
        clear_chapter_cache()
        self.addCleanup(clear_bible_cache)
        self.addCleanup(clear_chapter_cache)

    def _service_error(self):
        return AIServiceError(
            status_code=503,
            code="ai_temporarily_unavailable",
            message="Safe provider failure.",
            retryable=True,
        )

    async def _run_with_provider(self, provider_name: str):
        with mocked_bible_api():
            context = await get_scripture_context(
                "JHN", 3, verse=16, translation="BSB"
            )
            requests_seen = []

            async def capture(gemini_req, groq_req, openrouter_req):
                pass

            gemini = AsyncMock(return_value="Gemini answer.")
            groq = AsyncMock(return_value="Groq answer.")
            openrouter = AsyncMock(return_value="OpenRouter answer.")
            nvidia = AsyncMock(return_value="NVIDIA answer.")

            if provider_name == "groq":
                gemini = AsyncMock(side_effect=self._service_error())
            elif provider_name == "openrouter":
                gemini = AsyncMock(side_effect=self._service_error())
                groq = AsyncMock(side_effect=self._service_error())
            elif provider_name == "nvidia":
                gemini = AsyncMock(side_effect=self._service_error())
                groq = AsyncMock(side_effect=self._service_error())
                openrouter = AsyncMock(side_effect=self._service_error())

            with (
                patch.object(gemini_provider, "generate", new=gemini),
                patch.object(groq_provider, "generate", new=groq),
                patch.object(openrouter_provider, "generate", new=openrouter),
                patch.object(nvidia_provider, "generate", new=nvidia),
            ):
                reply = await ai_service.create_ai_chat_reply(
                    [{"role": "user", "content": "Explain John 3:16."}],
                    [context],
                )

            provider = {
                "gemini": gemini,
                "groq": groq,
                "openrouter": openrouter,
                "nvidia": nvidia,
            }[provider_name]

        self.assertTrue(reply.endswith("answer."))
        return provider.await_args.args[0]

    async def test_all_four_providers_receive_same_translation_context(self):
        requests = {
            name: await self._run_with_provider(name)
            for name in ("gemini", "groq", "openrouter", "nvidia")
        }
        instructions = {name: req.system_instruction for name, req in requests.items()}

        self.assertEqual(instructions["gemini"], instructions["groq"])
        self.assertEqual(instructions["groq"], instructions["openrouter"])
        self.assertEqual(instructions["openrouter"], instructions["nvidia"])
        for request in requests.values():
            self.assertIn(VERSES["BSB"][16], request.system_instruction)
            self.assertIn("[John 3:16 - BSB]", request.system_instruction)
            self.assertEqual(
                request.messages,
                [{"role": "user", "content": "Explain John 3:16."}],
            )

    async def test_preview_flow_passes_selected_translation_to_provider(self):
        with mocked_bible_api():
            gemini = AsyncMock(return_value="Preview answer.")
            groq = AsyncMock()
            openrouter = AsyncMock()
            nvidia = AsyncMock()

            with (
                patch.object(gemini_provider, "generate", new=gemini),
                patch.object(groq_provider, "generate", new=groq),
                patch.object(openrouter_provider, "generate", new=openrouter),
                patch.object(nvidia_provider, "generate", new=nvidia),
            ):
                result = await ai_service.create_ai_preview(
                    "What does this mean?",
                    "JHN",
                    3,
                    16,
                    translation="BSB",
                )

        self.assertEqual(result["scripture"]["translation_id"], "BSB")
        request = gemini.await_args.args[0]
        self.assertIn(VERSES["BSB"][16], request.system_instruction)
        self.assertIn("[John 3:16 - BSB]", request.system_instruction)


class SavedItemCompatibilityTests(unittest.TestCase):

    def test_saved_items_accept_kjv_and_other_translations(self):
        kjv = BookmarkCreate(
            translation_code="eng_kjv",
            book_id="JHN",
            chapter_number=3,
            verse_number=16,
        )
        bsb = BookmarkCreate(
            translation_code="BSB",
            book_id="JHN",
            chapter_number=3,
            verse_number=16,
        )
        highlight = HighlightCreate(
            translation_code="BSB",
            book_id="JHN",
            chapter_number=3,
            verse_number=16,
        )
        history = ReadingRecord(
            translation_code="BSB",
            book_id="JHN",
            chapter_number=3,
        )
        note = NoteCreate(
            title="Note",
            content="Content",
            translation_code="BSB",
            book_id="JHN",
            chapter_number=3,
            verse_number=16,
        )
        default_note = NoteCreate(
            title="Note",
            content="Content",
            book_id="JHN",
            chapter_number=3,
        )

        self.assertEqual(kjv.translation_code, "eng_kjv")
        self.assertEqual(bsb.translation_code, "BSB")
        self.assertEqual(highlight.translation_code, "BSB")
        self.assertEqual(history.translation_code, "BSB")
        self.assertEqual(note.translation_code, "BSB")
        self.assertEqual(default_note.translation_code, "eng_kjv")

    def test_saved_item_schema_rejects_malformed_translation(self):
        with self.assertRaises(Exception):
            BookmarkCreate(
                translation_code="bad id!",
                book_id="JHN",
                chapter_number=3,
                verse_number=16,
            )

        with self.assertRaises(Exception):
            ReadingRecord(
                translation_code="bad id!",
                book_id="JHN",
                chapter_number=3,
            )


if __name__ == "__main__":
    unittest.main()
