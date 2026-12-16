/*
 * Bible metadata, chapter loading, and daily devotional retrieval with
 * persistent localStorage caching and complete local KJV asset support
 * on Android.
 */

import { api, ApiError, getPreferences } from "./api.js";
import { isDeviceOffline } from "./connectivity.js";
import {
    isOfflineKjvEnabled,
    isTranslationBundledOffline,
    loadBundledKjvBooks,
    loadBundledKjvChapter,
    loadBundledKjvManifest,
} from "./offline-bible.js";
import {
    clearStoredDevotional,
    getCachedBooksForTranslation,
    getCachedChaptersForBook,
    getCachedTranslationStats,
    isChapterCached,
    listCachedChapters,
    readCachedBooks,
    readCachedChapter,
    readCachedDevotional,
    readCachedTranslations,
    writeCachedBooks,
    writeCachedChapter,
    writeCachedDevotional,
    writeCachedTranslations,
} from "./storage.js";
import { escapeHtml } from "./ui.js";

export const DEFAULT_TRANSLATION = "eng_kjv";

export {
    getCachedBooksForTranslation,
    getCachedChaptersForBook,
    getCachedTranslationStats,
    isChapterCached,
    isOfflineKjvEnabled,
    isTranslationBundledOffline,
    listCachedChapters,
};

const TRANSLATION_SELECTION_KEY = "sheeps.translation.v1";
const METADATA_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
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

async function fallbackBundledTranslations() {
    if (!isOfflineKjvEnabled()) {
        return null;
    }

    try {
        const manifest = await loadBundledKjvManifest();
        if (manifest?.translation) {
            return shapeTranslations({
                default: DEFAULT_TRANSLATION,
                translations: [manifest.translation],
            });
        }
    } catch (error) {
        return null;
    }

    return null;
}

export function getTranslations({ force = false } = {}) {
    if (force) {
        translationsPromise = null;
    }

    if (!translationsPromise) {
        translationsPromise = (async () => {
            const stored = !force ? readCachedTranslations() : null;

            if (stored?.translations?.length) {
                const payload = shapeTranslations(stored);

                // Refresh stale translation list quietly in the background when online.
                if (
                    !isDeviceOffline()
                    && Date.now() - (stored.at || 0) > METADATA_REFRESH_TTL_MS
                ) {
                    api.get("/api/bible/translations")
                        .then((fresh) => {
                            const shaped = shapeTranslations(fresh);
                            writeCachedTranslations(shaped);
                        })
                        .catch(() => {});
                }

                return payload;
            }

            if (isDeviceOffline()) {
                const bundled = await fallbackBundledTranslations();
                if (bundled) {
                    // Don't cache this single-item fallback permanently so the full
                    // catalog loads automatically once online.
                    translationsPromise = null;
                    return bundled;
                }

                throw new ApiError(
                    "Bible translations haven't been saved on this device yet.",
                    { status: 0, kind: "offline", code: "NOT_CACHED_OFFLINE" },
                );
            }

            try {
                const data = await api.get("/api/bible/translations");
                const payload = shapeTranslations(data);
                writeCachedTranslations(payload);
                return payload;
            } catch (error) {
                const fallback = readCachedTranslations();
                if (fallback?.translations?.length) {
                    return shapeTranslations(fallback);
                }

                const bundled = await fallbackBundledTranslations();
                if (bundled) {
                    translationsPromise = null;
                    return bundled;
                }

                throw error;
            }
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

export function getBooks(translation = getSelectedTranslation(), { force = false } = {}) {
    const key = String(translation || DEFAULT_TRANSLATION);

    if (force) {
        booksPromises.delete(key);
    }

    if (!booksPromises.has(key)) {
        const promise = (async () => {
            // Use the packaged offline KJV book list directly on Android
            // without making an internet request or duplicating in localStorage.
            if (isTranslationBundledOffline(key)) {
                try {
                    const bundledBooks = await loadBundledKjvBooks();
                    if (bundledBooks?.books?.length) {
                        return shapeBooks(bundledBooks);
                    }
                } catch (error) {
                    /* Fall through to cache / API if local asset fails. */
                }
            }

            const stored = !force ? readCachedBooks(key) : null;

            if (stored?.books?.length) {
                return shapeBooks(stored);
            }

            if (isDeviceOffline()) {
                throw new ApiError(
                    "This translation's book list hasn't been saved offline yet.",
                    { status: 0, kind: "offline", code: "NOT_CACHED_OFFLINE" },
                );
            }

            try {
                const data = await api.get(
                    `/api/bible/books?translation=${encodeURIComponent(key)}`,
                );
                const payload = shapeBooks(data);
                writeCachedBooks(key, payload);
                return payload;
            } catch (error) {
                const fallback = readCachedBooks(key);
                if (fallback?.books?.length) {
                    return shapeBooks(fallback);
                }
                throw error;
            }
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
    { signal, cacheOnly = false, bookName = "" } = {},
) {
    const translationId = String(translation || DEFAULT_TRANSLATION);
    const normalizedBook = String(bookId).toUpperCase();
    const chapterNum = Number(chapter);

    // On Android, serve complete KJV directly from packaged local assets
    // with zero network requests and zero localStorage duplication.
    if (isTranslationBundledOffline(translationId)) {
        try {
            const localData = await loadBundledKjvChapter(normalizedBook, chapterNum);
            if (localData?.chapter) {
                return localData;
            }
        } catch (error) {
            /* Fall back to cached / online path only if local asset read failed. */
        }
    }

    const key = `${translationId}.${normalizedBook}.${chapterNum}`;

    const memCached = chapterCache.get(key);
    if (memCached && Date.now() - memCached.at < CHAPTER_TTL_MS) {
        return {
            ...memCached.data,
            _cacheMeta: {
                fromCache: isDeviceOffline(),
                cachedAt: memCached.at,
            },
        };
    }

    const stored = readCachedChapter(normalizedBook, chapterNum, translationId);

    if (stored?.data && Date.now() - (stored.at || 0) < CHAPTER_TTL_MS) {
        chapterCache.set(key, { at: stored.at, data: stored.data });
        return {
            ...stored.data,
            _cacheMeta: {
                fromCache: true,
                cachedAt: stored.at,
            },
        };
    }

    if (cacheOnly || isDeviceOffline()) {
        if (stored?.data) {
            chapterCache.set(key, { at: stored.at, data: stored.data });
            return {
                ...stored.data,
                _cacheMeta: {
                    fromCache: true,
                    cachedAt: stored.at,
                    offline: true,
                },
            };
        }

        throw new ApiError(
            "This chapter hasn't been saved for offline reading yet.",
            { status: 0, kind: "offline", code: "NOT_CACHED_OFFLINE" },
        );
    }

    try {
        const data = await api.get(
            `/api/bible/${encodeURIComponent(normalizedBook)}/${chapterNum}`
            + `?translation=${encodeURIComponent(translationId)}`,
            { signal },
        );

        const now = Date.now();
        chapterCache.set(key, { at: now, data });
        writeCachedChapter(normalizedBook, chapterNum, translationId, data, bookName);
        return {
            ...data,
            _cacheMeta: {
                fromCache: false,
                cachedAt: now,
            },
        };
    } catch (error) {
        if (error?.kind !== "aborted" && stored?.data) {
            chapterCache.set(key, { at: stored.at, data: stored.data });
            return {
                ...stored.data,
                _cacheMeta: {
                    fromCache: true,
                    cachedAt: stored.at,
                    fallbackReason: error?.kind || "network",
                },
            };
        }
        throw error;
    }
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

export function getCachedDevotional() {
    if (devotionalCache?.data?.devotional?.periods?.length) {
        return devotionalCache;
    }

    const stored = readCachedDevotional();
    if (stored) {
        devotionalCache = stored;
        return stored;
    }

    return null;
}

function decorateCachedDevotional(entry, reason = "cached") {
    const isStaleDate = Boolean(entry.localDate && entry.localDate !== localIsoDate());
    return {
        ...entry.data,
        _cacheMeta: {
            fromCache: true,
            isStaleDate,
            cachedDate: entry.localDate || "",
            cachedAt: entry.at || 0,
            reason,
        },
    };
}

export function getTodayDevotional({ force = false, signal } = {}) {
    const existing = getCachedDevotional();

    if (isDeviceOffline()) {
        if (existing) {
            return Promise.resolve(decorateCachedDevotional(existing, "offline"));
        }

        return Promise.reject(
            new ApiError(
                "Today's devotional isn't saved on this device yet.",
                { status: 0, kind: "offline", code: "NO_CACHED_DEVOTIONAL" },
            ),
        );
    }

    if (!force && isFreshDevotionalCache(existing)) {
        return Promise.resolve(existing.data);
    }

    if (!force && devotionalPromise) {
        return devotionalPromise;
    }

    const requestPromise = (async () => {
        try {
            const data = await api.get("/api/devotional/today", { signal });
            const entry = {
                at: Date.now(),
                localDate: localIsoDate(),
                data,
            };
            devotionalCache = entry;
            writeCachedDevotional(entry);
            return data;
        } catch (error) {
            if (error?.kind !== "aborted" && existing) {
                return decorateCachedDevotional(existing, error?.kind || "unavailable");
            }
            throw error;
        }
    })().finally(() => {
        if (devotionalPromise === requestPromise) {
            devotionalPromise = null;
        }
    });

    devotionalPromise = requestPromise;
    return requestPromise;
}

export function clearDevotionalCache({ keepStored = true } = {}) {
    devotionalCache = null;
    devotionalPromise = null;

    if (!keepStored) {
        clearStoredDevotional();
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
