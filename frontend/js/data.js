/* Bible metadata + chapter loading with a small in-memory cache. */

import { api, getPreferences } from "./api.js";
import { escapeHtml } from "./ui.js";

export const DEFAULT_TRANSLATION = "eng_kjv";

const TRANSLATIONS_STORAGE_KEY = "sheeps.translations.v1";
const TRANSLATION_SELECTION_KEY = "sheeps.translation.v1";
const BOOKS_STORAGE_PREFIX = "sheeps.books.v2.";
const DEVOTIONAL_STORAGE_KEY = "sheeps.devotional.v1";
const CHAPTER_TTL_MS = 10 * 60 * 1000;
const DEVOTIONAL_CLIENT_TTL_MS = 5 * 60 * 1000;

let translationsPromise = null;
let devotionalCache = null;
let devotionalPromise = null;
const booksPromises = new Map();
const chapterCache = new Map();

export function translationLabel(meta) {
    if (!meta) {
        return "";
    }

    if (meta.id === DEFAULT_TRANSLATION) {
        return "KJV";
    }

    return meta.abbreviation || meta.shortName || meta.id || "";
}

export function translationName(meta) {
    if (!meta) {
        return "";
    }

    return meta.englishName || meta.fullName || meta.name || meta.id || "";
}

function shapeTranslations(data) {
    const translations = (data?.translations || [])
        .slice()
        .sort((a, b) => {
            const languageCompare = String(
                a.languageEnglishName || a.language || "",
            ).localeCompare(String(b.languageEnglishName || b.language || ""));

            if (languageCompare !== 0) {
                return languageCompare;
            }

            return translationName(a).localeCompare(translationName(b));
        });

    return {
        defaultTranslation: data?.default || DEFAULT_TRANSLATION,
        translations,
        byId: Object.fromEntries(translations.map((item) => [item.id, item])),
    };
}

export function getTranslations() {
    if (!translationsPromise) {
        translationsPromise = (async () => {
            try {
                const cached = JSON.parse(
                    sessionStorage.getItem(TRANSLATIONS_STORAGE_KEY) || "null",
                );

                if (cached?.translations?.length) {
                    return shapeTranslations(cached);
                }
            } catch (error) {
                /* Ignore an unreadable cache and fetch fresh data. */
            }

            const data = await api.get("/api/bible/translations");
            const payload = shapeTranslations(data);

            try {
                sessionStorage.setItem(
                    TRANSLATIONS_STORAGE_KEY,
                    JSON.stringify({
                        default: payload.defaultTranslation,
                        translations: payload.translations,
                    }),
                );
            } catch (error) {
                /* Storage is optional. */
            }

            return payload;
        })().catch((error) => {
            translationsPromise = null;
            throw error;
        });
    }

    return translationsPromise;
}

export function clearTranslationsCache() {
    translationsPromise = null;
}

export function getSelectedTranslation() {
    try {
        const stored = localStorage.getItem(TRANSLATION_SELECTION_KEY);

        if (stored) {
            return stored;
        }
    } catch (error) {
        /* Storage is optional. */
    }

    const preferred = getPreferences()?.default_translation;

    return typeof preferred === "string" && preferred ? preferred : DEFAULT_TRANSLATION;
}

export function setSelectedTranslation(translationId) {
    if (!translationId) {
        return;
    }

    try {
        localStorage.setItem(TRANSLATION_SELECTION_KEY, String(translationId));
    } catch (error) {
        /* Storage is optional; the current page still uses the selection. */
    }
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

export function getBooks(translation = getSelectedTranslation()) {
    const key = String(translation || DEFAULT_TRANSLATION);

    if (!booksPromises.has(key)) {
        const promise = (async () => {
            try {
                const cached = JSON.parse(
                    sessionStorage.getItem(`${BOOKS_STORAGE_PREFIX}${key}`) || "null",
                );

                if (cached?.books?.length) {
                    return shapeBooks(cached);
                }
            } catch (error) {
                /* Ignore an unreadable cache and fetch fresh data. */
            }

            const data = await api.get(
                `/api/bible/books?translation=${encodeURIComponent(key)}`,
            );
            const payload = shapeBooks(data);

            try {
                sessionStorage.setItem(
                    `${BOOKS_STORAGE_PREFIX}${key}`,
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
            booksPromises.delete(key);
            throw error;
        });

        booksPromises.set(key, promise);
    }

    return booksPromises.get(key);
}

export async function getChapter(
    bookId,
    chapter,
    translation = getSelectedTranslation(),
    { signal } = {},
) {
    const translationId = String(translation || DEFAULT_TRANSLATION);
    const key = `${translationId}.${bookId}.${chapter}`;
    const cached = chapterCache.get(key);

    if (cached && Date.now() - cached.at < CHAPTER_TTL_MS) {
        return cached.data;
    }

    const data = await api.get(
        `/api/bible/${encodeURIComponent(bookId)}/${Number(chapter)}`
        + `?translation=${encodeURIComponent(translationId)}`,
        { signal },
    );

    chapterCache.set(key, { at: Date.now(), data });
    return data;
}

export function clearChapterCache() {
    chapterCache.clear();
}

function localIsoDate() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}

function isFreshDevotionalCache(entry) {
    if (!entry || !entry.data?.devotional?.periods?.length) {
        return false;
    }

    if (entry.localDate !== localIsoDate()) {
        return false;
    }

    return Date.now() - entry.at < DEVOTIONAL_CLIENT_TTL_MS;
}

export function getTodayDevotional({ force = false, signal } = {}) {
    if (!force && isFreshDevotionalCache(devotionalCache)) {
        return Promise.resolve(devotionalCache.data);
    }

    if (!force) {
        try {
            const stored = JSON.parse(
                sessionStorage.getItem(DEVOTIONAL_STORAGE_KEY) || "null",
            );

            if (isFreshDevotionalCache(stored)) {
                devotionalCache = stored;
                return Promise.resolve(stored.data);
            }
        } catch (error) {
            /* Ignore unreadable session storage and fetch fresh data. */
        }
    }

    if (!force && devotionalPromise) {
        return devotionalPromise;
    }

    const requestPromise = (async () => {
        const data = await api.get("/api/devotional/today", { signal });
        const entry = {
            at: Date.now(),
            localDate: localIsoDate(),
            data,
        };
        devotionalCache = entry;

        try {
            sessionStorage.setItem(DEVOTIONAL_STORAGE_KEY, JSON.stringify(entry));
        } catch (error) {
            /* Storage is optional. */
        }

        return data;
    })().finally(() => {
        if (devotionalPromise === requestPromise) {
            devotionalPromise = null;
        }
    });

    devotionalPromise = requestPromise;
    return requestPromise;
}

export function clearDevotionalCache() {
    devotionalCache = null;
    devotionalPromise = null;

    try {
        sessionStorage.removeItem(DEVOTIONAL_STORAGE_KEY);
    } catch (error) {
        /* Storage is optional. */
    }
}

function itemText(item) {
    if (typeof item === "string") {
        return item;
    }

    if (!item || typeof item !== "object") {
        return "";
    }

    if (Array.isArray(item.content)) {
        return item.content.map(itemText).filter(Boolean).join(" ");
    }

    if (typeof item.text === "string") {
        return item.text;
    }

    return "";
}

function cleanVerseText(value) {
    return String(value || "")
        .replace(/¶/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

export function chapterBlocks(data) {
    const content = data?.chapter?.content || [];
    const blocks = [];

    for (const item of content) {
        if (item.type === "verse") {
            const text = cleanVerseText(itemText(item));

            if (text) {
                blocks.push({
                    type: "verse",
                    number: Number(item.number),
                    text,
                });
            }
            continue;
        }

        if (item.type === "line_break") {
            if (blocks.length && blocks.at(-1).type !== "break") {
                blocks.push({ type: "break" });
            }
            continue;
        }

        if (item.type === "hebrew_subtitle") {
            blocks.push({ type: "subtitle", text: cleanVerseText(itemText(item)) });
            continue;
        }

        if (item.type === "heading") {
            const text = cleanVerseText(itemText(item));

            if (text) {
                blocks.push({ type: "heading", text });
            }
            continue;
        }

        const text = cleanVerseText(itemText(item));

        if (text) {
            blocks.push({ type: "text", text });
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
