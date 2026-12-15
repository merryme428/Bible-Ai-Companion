"""Tests for deterministic reference detection and Scripture retrieval.

Run from the project root with:

    .venv\\Scripts\\python.exe -m unittest backend.tests.test_scripture -v
"""

import unittest

from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from backend.scripture.books import BOOKS_BY_ID
from backend.scripture.context import (
    build_chat_scripture_context,
    build_citations,
)
from backend.scripture.references import (
    BibleReference,
    detect_references,
    resolve_relative_references,
)
from backend.scripture.retrieval import (
    clear_chapter_cache,
    get_scripture_context,
)
from backend.scripture.validation import (
    append_validation_note,
    validate_answer_references,
)
from backend.ai_assistant.messages.message_service import (
    get_conversation_history,
)
from backend.ai_service import build_chat_system_instruction


class _FakeResult:
    def __init__(self, rows):
        self._rows = rows

    def mappings(self):
        return self

    def all(self):
        return self._rows


class _FakeSession:
    """Minimal stand-in for a SQLAlchemy session used by history tests."""

    def __init__(self, rows):
        self._rows = rows

    def execute(self, *_args, **_kwargs):
        return _FakeResult(self._rows)


DEFAULT_TRANSLATION_META = {
    "id": "eng_kjv",
    "abbreviation": "KJV",
    "fullName": "King James (Authorized) Version",
    "name": "King James (Authorized) Version",
    "englishName": "King James Version",
    "shortName": "KJAV",
    "language": "eng",
    "languageEnglishName": "English",
    "licenseUrl": "https://ebible.org/Scriptures/details.php?id=eng-kjv2006",
    "license": {
        "attribution": "not-required",
        "commercialUse": "allowed",
        "derivatives": "allowed",
        "copyleft": False,
        "publicDomain": True,
    },
    "aiAllowed": True,
    "attributionRequired": False,
    "attributionText": None,
}

FAKE_CHAPTER = {
    "chapter": {
        "content": [{"type": "heading", "content": ["Heading"]}]
        + [
            {
                "type": "verse",
                "number": number,
                "text": f"Verse {number} text.",
            }
            for number in range(1, 21)
        ]
    }
}


class ReferenceParserTests(unittest.TestCase):

    def labels(self, text):
        return [reference.label for reference in detect_references(text)]

    def test_common_references(self):
        self.assertEqual(self.labels("Explain John 3:16."), ["John 3:16"])
        self.assertEqual(
            self.labels("Read Genesis 1:1 and Psalm 23."),
            ["Genesis 1:1", "Psalms 23"],
        )
        self.assertEqual(self.labels("Ps. 23:1"), ["Psalms 23:1"])
        self.assertEqual(self.labels("Gen. 1:1"), ["Genesis 1:1"])

    def test_numbered_books_stay_distinct(self):
        self.assertEqual(self.labels("John 3:16"), ["John 3:16"])
        self.assertEqual(self.labels("1 John 3:16"), ["1 John 3:16"])
        self.assertEqual(self.labels("2 John 1:6"), ["2 John 1:6"])
        self.assertEqual(self.labels("3 John 1:2"), ["3 John 1:2"])
        self.assertEqual(self.labels("I John 3:16"), ["1 John 3:16"])
        self.assertEqual(self.labels("First John 4:8"), ["1 John 4:8"])
        self.assertEqual(self.labels("III John 1"), ["3 John 1"])
        self.assertEqual(self.labels("2nd Timothy 3:16"), ["2 Timothy 3:16"])
        self.assertEqual(self.labels("Jude 1:4"), ["Jude 1:4"])
        self.assertEqual(self.labels("Judges 2:1"), ["Judges 2:1"])

    def test_ranges_and_lists(self):
        self.assertEqual(
            self.labels("1 Corinthians 13:4-7"),
            ["1 Corinthians 13:4-7"],
        )
        self.assertEqual(
            self.labels("John 3:16,18-20"),
            ["John 3:16,18-20"],
        )
        self.assertEqual(
            self.labels("John 3:16; 18"),
            ["John 3:16,18"],
        )
        self.assertEqual(
            self.labels("John 3:16 and 18"),
            ["John 3:16,18"],
        )

    def test_alternative_phrasings(self):
        self.assertEqual(
            self.labels("Read chapter 3 of John."),
            ["John 3"],
        )
        self.assertEqual(
            self.labels("Read the 23rd Psalm."),
            ["Psalms 23"],
        )
        self.assertEqual(
            self.labels("Look at chapter 4 of 1 John."),
            ["1 John 4"],
        )
        self.assertEqual(self.labels("Open page 3 of John."), [])
        self.assertEqual(
            self.labels("The Revelation of John 1:1"),
            ["Revelation 1:1"],
        )
        self.assertEqual(
            self.labels("The Acts of the Apostles 2:38"),
            ["Acts 2:38"],
        )
        self.assertEqual(
            self.labels("The First Epistle to the Corinthians 13:4"),
            ["1 Corinthians 13:4"],
        )
        self.assertEqual(
            self.labels("The Second Letter to Timothy 3:16"),
            ["2 Timothy 3:16"],
        )

    def test_multiple_references(self):
        self.assertEqual(
            self.labels("Compare John 3:16 with Romans 5:8"),
            ["John 3:16", "Romans 5:8"],
        )
        self.assertEqual(
            self.labels(
                "Song of Solomon 2:1; 1 Peter 5:7; 2 Kings 5:1"
            ),
            ["Song of Solomon 2:1", "1 Peter 5:7", "2 Kings 5:1"],
        )

    def test_zero_verse_is_not_a_whole_chapter(self):
        references = detect_references("John 3:0")

        self.assertEqual([r.label for r in references], ["John 3:0"])
        self.assertFalse(references[0].whole_chapter)

    def test_false_positives(self):
        self.assertEqual(self.labels("the book of Job"), [])
        self.assertEqual(self.labels("I read 3 books"), [])
        self.assertEqual(self.labels("Please mark the chapter"), [])
        self.assertEqual(self.labels("How do I pray?"), [])

    def test_every_book_name_parses(self):
        for book in BOOKS_BY_ID.values():
            with self.subTest(book=book.name):
                references = detect_references(f"{book.name} 1:1")

                self.assertTrue(references)
                self.assertEqual(
                    references[0].book_id,
                    book.book_id,
                )

    def test_relative_references(self):
        base = BibleReference("JHN", "John", 3, ((16, 18),))

        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Can you explain that verse more?", [base]
            )],
            ["John 3:16-18"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "What about verse 17?", [base]
            )],
            ["John 3:17"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "What does chapter 4 say?", [base]
            )],
            ["John 4"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Read the next chapter", [base]
            )],
            ["John 4"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Read the previous chapter", [base]
            )],
            ["John 2"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Read the next verse", [base]
            )],
            ["John 3:19"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Read the previous verse", [base]
            )],
            ["John 3:15"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "What does that mean?", [base]
            )],
            ["John 3:16-18"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "How do I forgive someone who hurt me? I keep thinking about it.",
                [base],
            )],
            [],
        )
        self.assertEqual(
            resolve_relative_references("What about faith?", [base]),
            [],
        )

        several = [
            BibleReference("JHN", "John", 3, ((16, 16),)),
            BibleReference("ROM", "Romans", 5, ((8, 8),)),
        ]

        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Tell me more", several
            )],
            ["John 3:16", "Romans 5:8"],
        )
        self.assertEqual(
            [reference.label for reference in resolve_relative_references(
                "Explain that verse more", several
            )],
            ["John 3:16"],
        )


class ScriptureRetrievalTests(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        clear_chapter_cache()

        self.fetch_patcher = patch(
            "backend.scripture.retrieval.fetch_bible_data",
            new=AsyncMock(return_value=FAKE_CHAPTER),
        )
        self.fetch = self.fetch_patcher.start()
        self.addCleanup(self.fetch_patcher.stop)

        self.translation_patcher = patch(
            "backend.scripture.retrieval.require_translation",
            new=AsyncMock(return_value=DEFAULT_TRANSLATION_META),
        )
        self.translation_patcher.start()
        self.addCleanup(self.translation_patcher.stop)
        self.addCleanup(clear_chapter_cache)

    async def test_single_verse(self):
        context = await get_scripture_context("JHN", 3, verse=16)

        self.assertEqual(context["reference"], "John 3:16")
        self.assertEqual(context["translation"], "KJV")
        self.assertEqual(
            [verse["number"] for verse in context["verses"]],
            [16],
        )

    async def test_verse_range(self):
        context = await get_scripture_context(
            "JHN",
            3,
            verse_ranges=((16, 18),),
        )

        self.assertEqual(context["reference"], "John 3:16-18")
        self.assertEqual(
            [verse["number"] for verse in context["verses"]],
            [16, 17, 18],
        )

    async def test_whole_chapter(self):
        context = await get_scripture_context("JHN", 3)

        self.assertEqual(context["reference"], "John 3")
        self.assertEqual(len(context["verses"]), 20)

    async def test_cache_avoids_repeat_fetch(self):
        await get_scripture_context("JHN", 3, verse=16)
        await get_scripture_context("JHN", 3, verse=17)

        self.assertEqual(self.fetch.await_count, 1)

    async def test_unknown_book(self):
        with self.assertRaises(HTTPException) as raised:
            await get_scripture_context("XYZ", 1)

        self.assertEqual(raised.exception.status_code, 400)

    async def test_invalid_chapter(self):
        with self.assertRaises(HTTPException) as raised:
            await get_scripture_context("JHN", 25)

        self.assertEqual(raised.exception.status_code, 404)
        self.assertEqual(self.fetch.await_count, 0)

    async def test_strips_pilcrow_markers(self):
        self.fetch.return_value = {
            "chapter": {
                "content": [
                    {
                        "type": "verse",
                        "number": 1,
                        "text": "\u00b6 In the beginning God created.",
                    }
                ]
            }
        }

        context = await get_scripture_context("GEN", 1, verse=1)

        self.assertEqual(
            context["verses"][0]["text"],
            "In the beginning God created.",
        )

    async def test_context_builder_explicit_reference(self):
        contexts = await build_chat_scripture_context("Explain John 3:16")

        self.assertEqual(len(contexts), 1)
        self.assertEqual(contexts[0]["reference"], "John 3:16")

    async def test_context_builder_reuses_followup(self):
        contexts = await build_chat_scripture_context("Explain John 3:16")
        followup = await build_chat_scripture_context(
            "Can you explain that verse more?",
            contexts,
        )

        self.assertEqual(followup[0]["reference"], "John 3:16")
        self.assertEqual(self.fetch.await_count, 1)

    async def test_context_builder_reuses_stored_citations(self):
        contexts = await build_chat_scripture_context("Explain John 3:16")
        citations = build_citations(contexts)
        followup = await build_chat_scripture_context(
            "Can you explain that verse more?",
            citations["passages"],
        )

        self.assertEqual(followup[0]["reference"], "John 3:16")
        self.assertTrue(followup[0]["scripture_text"])
        self.assertIn(
            "Verse 16 text.",
            build_chat_system_instruction(followup),
        )
        self.assertEqual(self.fetch.await_count, 1)

    async def test_context_builder_adjusts_verse(self):
        contexts = await build_chat_scripture_context("Explain John 3:16")
        followup = await build_chat_scripture_context(
            "What about verse 17?",
            contexts,
        )

        self.assertEqual(followup[0]["reference"], "John 3:17")

    async def test_context_builder_ignores_new_topic(self):
        contexts = await build_chat_scripture_context("Explain John 3:16")
        followup = await build_chat_scripture_context(
            "How do I pray when I feel distant from God?",
            contexts,
        )

        self.assertEqual(followup, [])

        unrelated = await build_chat_scripture_context(
            "What verse talks about anxiety?",
            contexts,
        )

        self.assertEqual(unrelated, [])

    async def test_context_builder_skips_invalid_reference(self):
        contexts = await build_chat_scripture_context("Explain John 25:1")

        self.assertEqual(contexts, [])

    async def test_validation_flags_bad_verse(self):
        await get_scripture_context("JHN", 3, verse=16)

        validation = validate_answer_references(
            "See John 3:16 and John 3:99."
        )

        self.assertTrue(validation["invalid_references"])
        self.assertIn("John 3", validation["invalid_references"][0])

    async def test_validation_flags_bad_chapter(self):
        validation = validate_answer_references("See John 25:1.")

        self.assertEqual(
            validation["invalid_references"],
            ["John 25:1"],
        )

    def test_validation_note(self):
        answer = append_validation_note(
            "The answer.",
            {"invalid_references": ["John 25:1"]},
        )

        self.assertIn("could not verify", answer)
        self.assertIn("John 25:1", answer)


class PromptTests(unittest.TestCase):

    def test_scripture_is_in_the_system_instruction(self):
        instruction = build_chat_system_instruction([
            {
                "reference": "John 3:16",
                "scripture_text": "16. For God so loved the world.",
            }
        ])

        self.assertIn("APP-PROVIDED SCRIPTURE", instruction)
        self.assertIn("For God so loved the world.", instruction)
        self.assertIn("John 3:16", instruction)

    def test_missing_scripture_is_explained(self):
        instruction = build_chat_system_instruction([])

        self.assertIn("No APP-PROVIDED SCRIPTURE block is available", instruction)


class HistoryTests(unittest.TestCase):

    def test_history_starts_with_user(self):
        db = _FakeSession([
            {"role": "user", "content": "New question"},
            {"role": "assistant", "content": "Old answer"},
        ])

        history = get_conversation_history(db, 1)

        self.assertEqual(
            history,
            [{"role": "user", "content": "New question"}],
        )

    def test_history_merges_consecutive_roles(self):
        db = _FakeSession([
            {"role": "user", "content": "Second question"},
            {"role": "user", "content": "First question"},
            {"role": "assistant", "content": "First answer"},
            {"role": "user", "content": "Opening question"},
        ])

        history = get_conversation_history(db, 1)

        self.assertEqual(
            [item["role"] for item in history],
            ["user", "assistant", "user"],
        )
        self.assertEqual(
            history[-1]["content"],
            "First question\n\nSecond question",
        )


if __name__ == "__main__":
    unittest.main()
