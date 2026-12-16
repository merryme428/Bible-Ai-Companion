"""Fetch, package, and validate the complete Public Domain KJV Bible for offline Android reading.

Source:
    Free Use Bible API (HelloAO) — ``https://bible.helloao.org/api/eng_kjv/complete.json``
    Translation: King James Version (``eng_kjv``)
    License: Public Domain (``publicDomain: true``, ``attribution: not-required``,
             ``commercialUse: allowed``, ``derivatives: allowed``)
    Origin: https://ebible.org/Scriptures/details.php?id=eng-kjv2006

Output layout (``offline-bible/eng_kjv/``):
    - ``manifest.json`` : translation metadata, counts, checksums, and book IDs
    - ``books.json``    : all 66 books matching Sheep's ``/api/bible/books`` schema
    - ``<BOOK>.json``   : 66 per-book files containing all chapters and unmodified
                          verse content blocks matching Sheep's ``chapterBlocks()`` parser

This script never invents, alters, or omits verse wording, chapters, or books.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from typing import Any

import httpx

PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = PROJECT_ROOT / "offline-bible" / "eng_kjv"
COMPLETE_URL = "https://bible.helloao.org/api/eng_kjv/complete.json"

EXPECTED_BOOKS = 66
EXPECTED_CHAPTERS = 1189
EXPECTED_VERSES = 31102

EXPECTED_OT_BOOKS = 39
EXPECTED_NT_BOOKS = 27

# Canonical 66-book USFM IDs in order.
CANONICAL_BOOK_IDS: tuple[str, ...] = (
    # Old Testament (39)
    "GEN", "EXO", "LEV", "NUM", "DEU", "JOS", "JDG", "RUT", "1SA", "2SA",
    "1KI", "2KI", "1CH", "2CH", "EZR", "NEH", "EST", "JOB", "PSA", "PRO",
    "ECC", "SNG", "ISA", "JER", "LAM", "EZK", "DAN", "HOS", "JOL", "AMO",
    "OBA", "JON", "MIC", "NAM", "HAB", "ZEP", "HAG", "ZEC", "MAL",
    # New Testament (27)
    "MAT", "MRK", "LUK", "JHN", "ACT", "ROM", "1CO", "2CO", "GAL", "EPH",
    "PHP", "COL", "1TH", "2TH", "1TI", "2TI", "TIT", "PHM", "HEB", "JAS",
    "1PE", "2PE", "1JN", "2JN", "3JN", "JUD", "REV",
)


def _extract_text(item: Any) -> str:
    if isinstance(item, str):
        return item
    if isinstance(item, dict):
        if isinstance(item.get("content"), list):
            return " ".join(part for part in (_extract_text(x) for x in item["content"]) if part)
        if isinstance(item.get("text"), str):
            return item["text"]
    return ""


def _build_translation_meta(raw_meta: dict[str, Any]) -> dict[str, Any]:
    license_info = raw_meta.get("license") or {}
    return {
        "id": "eng_kjv",
        "name": str(raw_meta.get("name") or "King James (Authorized) Version"),
        "englishName": str(raw_meta.get("englishName") or "King James Version"),
        "fullName": str(raw_meta.get("englishName") or "King James Version"),
        "shortName": str(raw_meta.get("shortName") or "KJV"),
        "abbreviation": "KJV",
        "language": str(raw_meta.get("language") or "eng"),
        "languageName": str(raw_meta.get("languageName") or "English"),
        "languageEnglishName": str(raw_meta.get("languageEnglishName") or "English"),
        "textDirection": str(raw_meta.get("textDirection") or "ltr"),
        "website": raw_meta.get("website") or "https://ebible.org/Scriptures/details.php?id=eng-kjv2006",
        "licenseUrl": raw_meta.get("licenseUrl") or "https://ebible.org/Scriptures/details.php?id=eng-kjv2006",
        "license": {
            "attribution": license_info.get("attribution", "not-required"),
            "commercialUse": license_info.get("commercialUse", "allowed"),
            "derivatives": license_info.get("derivatives", "allowed"),
            "copyleft": bool(license_info.get("copyleft", False)),
            "publicDomain": bool(license_info.get("publicDomain", True)),
        },
        "aiAllowed": True,
        "attributionRequired": False,
        "attributionText": None,
        "numberOfBooks": EXPECTED_BOOKS,
        "totalNumberOfChapters": EXPECTED_CHAPTERS,
        "totalNumberOfVerses": EXPECTED_VERSES,
        "bundledOffline": True,
    }


def _compact_content_item(item: Any) -> Any:
    """Keep the exact block shape expected by frontend chapterBlocks() without altering verse text."""
    if not isinstance(item, dict):
        return item

    block_type = item.get("type")
    if block_type == "verse":
        return {
            "type": "verse",
            "number": int(item["number"]),
            "content": item.get("content", []),
        }
    if block_type == "line_break":
        return {"type": "line_break"}
    if block_type in {"heading", "hebrew_subtitle"}:
        return {
            "type": block_type,
            "content": item.get("content", []),
        }
    return item


def build_offline_kjv(output_dir: Path = OUTPUT_DIR) -> dict[str, Any]:
    print(f"Fetching complete KJV dataset from {COMPLETE_URL} ...")
    with httpx.Client(timeout=60.0, trust_env=False, follow_redirects=False) as client:
        response = client.get(COMPLETE_URL)
        response.raise_for_status()
        raw_bytes = response.content

    source_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    payload = json.loads(raw_bytes.decode("utf-8"))

    raw_translation = payload.get("translation")
    raw_books = payload.get("books")
    if not isinstance(raw_translation, dict) or not isinstance(raw_books, list):
        raise RuntimeError("Unexpected HelloAO complete.json payload structure.")

    license_info = raw_translation.get("license") or {}
    if not license_info.get("publicDomain"):
        raise RuntimeError("Refusing to bundle translation that is not marked Public Domain.")

    translation_meta = _build_translation_meta(raw_translation)

    output_dir.mkdir(parents=True, exist_ok=True)
    # Remove any stale JSON files before writing fresh validated output.
    for existing in output_dir.glob("*.json"):
        existing.unlink()

    sorted_books = sorted(raw_books, key=lambda b: int(b.get("order") or 0))
    if len(sorted_books) != EXPECTED_BOOKS:
        raise RuntimeError(f"Expected {EXPECTED_BOOKS} books, got {len(sorted_books)}.")

    books_index: list[dict[str, Any]] = []
    total_chapters = 0
    total_verses = 0
    total_bytes_written = 0

    for idx, raw_book in enumerate(sorted_books):
        book_id = str(raw_book["id"]).upper()
        expected_id = CANONICAL_BOOK_IDS[idx]
        if book_id != expected_id:
            raise RuntimeError(
                f"Book order mismatch at index {idx}: expected {expected_id}, got {book_id}."
            )

        book_meta = {
            "id": book_id,
            "translationId": "eng_kjv",
            "name": str(raw_book["name"]),
            "commonName": str(raw_book.get("commonName") or raw_book["name"]),
            "shortName": str(raw_book.get("shortName") or raw_book["name"]),
            "title": str(raw_book.get("title") or raw_book["name"]),
            "order": int(raw_book["order"]),
            "numberOfChapters": int(raw_book["numberOfChapters"]),
            "totalNumberOfVerses": int(raw_book.get("totalNumberOfVerses") or 0),
        }

        raw_chapters = raw_book.get("chapters")
        if not isinstance(raw_chapters, list) or len(raw_chapters) != book_meta["numberOfChapters"]:
            raise RuntimeError(
                f"{book_id}: expected {book_meta['numberOfChapters']} chapters, "
                f"got {len(raw_chapters) if isinstance(raw_chapters, list) else 'invalid'}."
            )

        chapters_map: dict[str, dict[str, Any]] = {}
        book_verse_count = 0

        for expected_chap_num, chap_wrapper in enumerate(raw_chapters, start=1):
            chap_obj = chap_wrapper.get("chapter") if isinstance(chap_wrapper, dict) else None
            if not isinstance(chap_obj, dict):
                raise RuntimeError(f"{book_id} chapter {expected_chap_num}: missing chapter object.")

            chap_num = int(chap_obj["number"])
            if chap_num != expected_chap_num:
                raise RuntimeError(
                    f"{book_id}: expected chapter {expected_chap_num}, got {chap_num}."
                )

            raw_content = chap_obj.get("content")
            if not isinstance(raw_content, list) or not raw_content:
                raise RuntimeError(f"{book_id} {chap_num}: empty chapter content.")

            compacted = [_compact_content_item(item) for item in raw_content]
            verse_numbers: list[int] = []
            for block in compacted:
                if isinstance(block, dict) and block.get("type") == "verse":
                    vnum = int(block["number"])
                    vtext = _extract_text(block).strip()
                    if not vtext:
                        raise RuntimeError(f"{book_id} {chap_num}:{vnum} has empty verse text.")
                    verse_numbers.append(vnum)

            if not verse_numbers:
                raise RuntimeError(f"{book_id} {chap_num}: no verses found.")
            expected_nums = list(range(1, len(verse_numbers) + 1))
            if verse_numbers != expected_nums:
                raise RuntimeError(
                    f"{book_id} {chap_num}: non-contiguous verse numbering "
                    f"(got {verse_numbers[:5]}..{verse_numbers[-5:]})."
                )

            chapters_map[str(chap_num)] = {
                "number": chap_num,
                "content": compacted,
            }
            book_verse_count += len(verse_numbers)
            total_chapters += 1

        if book_meta["totalNumberOfVerses"] and book_verse_count != book_meta["totalNumberOfVerses"]:
            raise RuntimeError(
                f"{book_id}: verse count {book_verse_count} != metadata {book_meta['totalNumberOfVerses']}."
            )

        book_meta["totalNumberOfVerses"] = book_verse_count
        total_verses += book_verse_count
        books_index.append(book_meta)

        book_payload = {
            "book": book_meta,
            "chapters": chapters_map,
        }
        book_file = output_dir / f"{book_id}.json"
        book_json = json.dumps(book_payload, ensure_ascii=False, separators=(",", ":"))
        book_file.write_text(book_json, encoding="utf-8")
        total_bytes_written += book_file.stat().st_size

    if total_chapters != EXPECTED_CHAPTERS:
        raise RuntimeError(f"Expected {EXPECTED_CHAPTERS} chapters, got {total_chapters}.")
    if total_verses != EXPECTED_VERSES:
        raise RuntimeError(f"Expected {EXPECTED_VERSES} verses, got {total_verses}.")

    books_payload = {
        "translation": translation_meta,
        "books": books_index,
    }
    books_file = output_dir / "books.json"
    books_file.write_text(
        json.dumps(books_payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    total_bytes_written += books_file.stat().st_size

    manifest = {
        "version": 1,
        "translationId": "eng_kjv",
        "translation": translation_meta,
        "booksCount": len(books_index),
        "chaptersCount": total_chapters,
        "versesCount": total_verses,
        "sourceUrl": COMPLETE_URL,
        "sourceSha256": source_sha256,
        "bookIds": [book["id"] for book in books_index],
    }
    manifest_file = output_dir / "manifest.json"
    manifest_file.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    total_bytes_written += manifest_file.stat().st_size

    return {
        "output_dir": str(output_dir),
        "books": len(books_index),
        "chapters": total_chapters,
        "verses": total_verses,
        "total_bytes": total_bytes_written,
    }


def validate_offline_kjv(output_dir: Path = OUTPUT_DIR) -> dict[str, Any]:
    """Validate an already-built offline KJV directory on disk."""
    manifest_path = output_dir / "manifest.json"
    books_path = output_dir / "books.json"
    if not manifest_path.is_file() or not books_path.is_file():
        raise FileNotFoundError(f"Offline KJV bundle missing in {output_dir}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    books_doc = json.loads(books_path.read_text(encoding="utf-8"))
    books = books_doc.get("books") or []

    if len(books) != EXPECTED_BOOKS:
        raise RuntimeError(f"Expected {EXPECTED_BOOKS} books in books.json, found {len(books)}.")

    chapters_seen = 0
    verses_seen = 0

    for idx, book in enumerate(books):
        book_id = book["id"]
        if book_id != CANONICAL_BOOK_IDS[idx]:
            raise RuntimeError(f"Unexpected book {book_id} at position {idx}.")

        book_file = output_dir / f"{book_id}.json"
        if not book_file.is_file():
            raise FileNotFoundError(f"Missing book file: {book_file}")

        book_data = json.loads(book_file.read_text(encoding="utf-8"))
        chapters = book_data.get("chapters") or {}
        expected_ch = int(book["numberOfChapters"])
        if len(chapters) != expected_ch:
            raise RuntimeError(f"{book_id}: expected {expected_ch} chapters, got {len(chapters)}.")

        for ch_num in range(1, expected_ch + 1):
            chap = chapters.get(str(ch_num))
            if not chap or int(chap.get("number", 0)) != ch_num:
                raise RuntimeError(f"{book_id} {ch_num}: invalid chapter entry.")
            verses = [b for b in chap.get("content", []) if isinstance(b, dict) and b.get("type") == "verse"]
            if not verses:
                raise RuntimeError(f"{book_id} {ch_num}: no verses.")
            chapters_seen += 1
            verses_seen += len(verses)

    if chapters_seen != EXPECTED_CHAPTERS or verses_seen != EXPECTED_VERSES:
        raise RuntimeError(
            f"Validation mismatch: chapters={chapters_seen} (expected {EXPECTED_CHAPTERS}), "
            f"verses={verses_seen} (expected {EXPECTED_VERSES})."
        )

    return {
        "books": len(books),
        "chapters": chapters_seen,
        "verses": verses_seen,
        "manifest_version": manifest.get("version"),
    }


def main() -> int:
    validate_only = "--validate-only" in sys.argv
    try:
        if validate_only:
            summary = validate_offline_kjv()
            print(
                f"Validated offline KJV bundle: {summary['books']} books, "
                f"{summary['chapters']} chapters, {summary['verses']} verses."
            )
            return 0

        result = build_offline_kjv()
        summary = validate_offline_kjv()
        size_mb = result["total_bytes"] / (1024 * 1024)
        print(
            f"Built & validated offline KJV bundle in {result['output_dir']}: "
            f"{summary['books']} books, {summary['chapters']} chapters, "
            f"{summary['verses']} verses ({size_mb:.2f} MB uncompressed)."
        )
        return 0
    except Exception as exc:
        print(f"Offline KJV build failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
