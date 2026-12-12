/* Bible metadata + chapter loading with a small in-memory cache. */

import { api } from "./api.js";
import { escapeHtml } from "./ui.js";

const BOOKS_STORAGE_KEY = "sheeps.books.v1";
const CHAPTER_TTL_MS = 10 * 60 * 1000;

let booksPromise = null;
const chapterCache = new Map();

export function getBooks() {
    if (!booksPromise) {
        booksPromise = (async () => {
            try {
                const cached = JSON.parse(sessionStorage.getItem(BOOKS_STORAGE_KEY) || "null");

                if (cached?.books?.length) {
                    return shapeBooks(cached);
                }
            } catch (error) {
                /* Ignore an unreadable cache and fetch fresh data. */
            }

            const data = await api.get("/api/bible/books");
            const payload = shapeBooks(data);

            try {
                sessionStorage.setItem(
                    BOOKS_STORAGE_KEY,
                    JSON.stringify({
                        translation: payload.translation,
                        books: payload.books,
                    }),
                );
            } catch (error) {
                /* Storage is optional. */
            }

            return payload;
        })().catch((error) => {
            booksPromise = null;
            throw error;
        });
    }

    return booksPromise;
}

function shapeBooks(data) {
    const books = (data?.books || [])
        .slice()
        .sort((a, b) => (a.order || 0) - (b.order || 0));

    return {
        translation: data?.translation || null,
        books,
        byId: Object.fromEntries(books.map((book) => [book.id, book])),
    };
}

export async function getChapter(bookId, chapter, { signal } = {}) {
    const key = `${bookId}.${chapter}`;
    const cached = chapterCache.get(key);

    if (cached && Date.now() - cached.at < CHAPTER_TTL_MS) {
        return cached.data;
    }

    const data = await api.get(
        `/api/bible/${encodeURIComponent(bookId)}/${Number(chapter)}`,
        { signal },
    );

    chapterCache.set(key, { at: Date.now(), data });
    return data;
}

export function clearChapterCache() {
    chapterCache.clear();
}

export function chapterBlocks(data) {
    const content = data?.chapter?.content || [];
    const blocks = [];

    for (const item of content) {
        if (item.type === "verse") {
            blocks.push({
                type: "verse",
                number: Number(item.number),
                text: String(item.text || "").replace(/^¶\s*/, ""),
            });
            continue;
        }

        if (item.type === "line_break") {
            if (blocks.length && blocks.at(-1).type !== "break") {
                blocks.push({ type: "break" });
            }
            continue;
        }

        if (item.type === "hebrew_subtitle") {
            blocks.push({ type: "subtitle", text: String(item.text || "") });
            continue;
        }

        if (item.type === "heading") {
            const text = Array.isArray(item.content)
                ? item.content.join(" ")
                : String(item.content || "");

            if (text) {
                blocks.push({ type: "heading", text });
            }
            continue;
        }

        if (item.text) {
            blocks.push({ type: "text", text: String(item.text) });
        }
    }

    while (blocks.length && blocks.at(-1).type === "break") {
        blocks.pop();
    }

    return blocks;
}

export function chapterVerses(data) {
    return chapterBlocks(data).filter((block) => block.type === "verse");
}

export function findVerse(data, number) {
    return chapterVerses(data).find((verse) => verse.number === Number(number)) || null;
}

export function getBook(booksById, bookId) {
    return booksById?.[bookId] || {
        id: bookId,
        name: bookId,
        numberOfChapters: 150,
    };
}

export function referenceLabel(booksById, bookId, chapter, verse = null) {
    const book = getBook(booksById, bookId);
    const reference = `${book.name} ${chapter}`;

    return verse ? `${reference}:${verse}` : reference;
}

export function verseKey(bookId, chapter, verse) {
    return `${bookId}.${Number(chapter)}.${Number(verse)}`;
}

export function bookOptions(books, selectedId = "", { includeNone = false } = {}) {
    const options = includeNone ? ['<option value="">None</option>'] : [];

    for (const book of books) {
        const selected = book.id === selectedId ? " selected" : "";
        options.push(
            `<option value="${escapeHtml(book.id)}"${selected}>${escapeHtml(book.name)}</option>`,
        );
    }

    return options.join("");
}

export function chapterOptions(book, selectedChapter) {
    const total = Math.max(1, Number(book?.numberOfChapters) || 1);
    const options = [];

    for (let chapter = 1; chapter <= total; chapter += 1) {
        const selected = chapter === Number(selectedChapter) ? " selected" : "";
        options.push(`<option value="${chapter}"${selected}>${chapter}</option>`);
    }

    return options.join("");
}

export function adjacentChapter(books, bookId, chapter, direction) {
    const index = books.findIndex((book) => book.id === bookId);

    if (index === -1) {
        return null;
    }

    const book = books[index];
    const total = Math.max(1, Number(book.numberOfChapters) || 1);
    const next = chapter + direction;

    if (next >= 1 && next <= total) {
        return { bookId, chapter: next };
    }

    const neighbour = books[index + direction];

    if (!neighbour) {
        return null;
    }

    return {
        bookId: neighbour.id,
        chapter: direction > 0 ? 1 : Math.max(1, Number(neighbour.numberOfChapters) || 1),
    };
}

export function aiDraftForPassage(booksById, bookId, chapter, verse, text) {
    const reference = referenceLabel(booksById, bookId, chapter, verse);
    const quoted = String(text || "").trim();

    if (!quoted) {
        return `Help me understand ${reference}.`;
    }

    return `Help me understand ${reference}: “${quoted}”`;
}
