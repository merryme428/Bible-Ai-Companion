/*
 * Persistent local storage layer for Sheep's offline support.
 *
 * Uses localStorage with safe JSON parsing, bounded LRU caches, and graceful
 * degradation when storage is unavailable or full.
 */

const KEYS = {
    translations: "sheeps.cache.translations.v1",
    booksIndex: "sheeps.cache.books.index.v1",
    booksPrefix: "sheeps.cache.books.v1.",
    chaptersIndex: "sheeps.cache.chapters.index.v1",
    chapterPrefix: "sheeps.cache.chapter.v1.",
    devotional: "sheeps.cache.devotional.v1",
    aiConversations: "sheeps.cache.ai.conversations.v1",
    aiMessagesIndex: "sheeps.cache.ai.messages.index.v1",
    aiMessagePrefix: "sheeps.cache.ai.messages.v1.",
    aiDrafts: "sheeps.cache.ai.drafts.v1",
    noteDraft: "sheeps.cache.note.draft.v1",
    pendingPreferences: "sheeps.cache.preferences.pending.v1",
    libraryPrefix: "sheeps.cache.library.v1.",
};

const MAX_CACHED_BOOK_LISTS = 10;
const MAX_CACHED_CHAPTERS = 80;
const MAX_CACHED_CONVERSATIONS = 25;

function getStorage() {
    try {
        if (typeof localStorage === "undefined") {
            return null;
        }
        return localStorage;
    } catch (error) {
        return null;
    }
}

function readJson(key, fallback = null) {
    const store = getStorage();
    if (!store) {
        return fallback;
    }

    try {
        const raw = store.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch (error) {
        return fallback;
    }
}

function removeKey(key) {
    const store = getStorage();
    if (!store) {
        return;
    }

    try {
        store.removeItem(key);
    } catch (error) {
        /* Storage removal is best-effort. */
    }
}

function evictOldestChapters(count = 5) {
    const index = readJson(KEYS.chaptersIndex, []);
    if (!Array.isArray(index) || !index.length) {
        return false;
    }

    // Oldest entries are at the end (most recently used at index 0).
    const removed = index.splice(Math.max(0, index.length - count), count);
    for (const entry of removed) {
        if (entry?.key) {
            removeKey(`${KEYS.chapterPrefix}${entry.key}`);
        }
    }

    const store = getStorage();
    if (store) {
        try {
            store.setItem(KEYS.chaptersIndex, JSON.stringify(index));
        } catch (error) {
            /* Ignore follow-up write failure. */
        }
    }

    return removed.length > 0;
}

function writeJson(key, value) {
    const store = getStorage();
    if (!store) {
        return false;
    }

    const serialized = JSON.stringify(value);

    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            store.setItem(key, serialized);
            return true;
        } catch (error) {
            // Free space by evicting oldest cached chapters on quota errors.
            if (!evictOldestChapters(6)) {
                return false;
            }
        }
    }

    return false;
}

/* -------------------------------------------------------------------------
 * Bible metadata & chapters cache
 * ---------------------------------------------------------------------- */

export function readCachedTranslations() {
    const entry = readJson(KEYS.translations, null);
    if (!entry?.translations?.length) {
        return null;
    }
    return entry;
}

export function writeCachedTranslations(payload) {
    if (!payload?.translations?.length) {
        return false;
    }

    return writeJson(KEYS.translations, {
        at: Date.now(),
        default: payload.defaultTranslation || payload.default,
        translations: payload.translations,
    });
}

export function readCachedBooks(translationId) {
    if (!translationId) {
        return null;
    }
    const entry = readJson(`${KEYS.booksPrefix}${translationId}`, null);
    if (!entry?.books?.length) {
        return null;
    }
    return entry;
}

export function writeCachedBooks(translationId, payload) {
    if (!translationId || !payload?.books?.length) {
        return false;
    }

    const ok = writeJson(`${KEYS.booksPrefix}${translationId}`, {
        at: Date.now(),
        translation: payload.translation || null,
        books: payload.books,
    });

    if (!ok) {
        return false;
    }

    const index = readJson(KEYS.booksIndex, []).filter((id) => id !== translationId);
    index.unshift(translationId);

    while (index.length > MAX_CACHED_BOOK_LISTS) {
        const evicted = index.pop();
        if (evicted) {
            removeKey(`${KEYS.booksPrefix}${evicted}`);
        }
    }

    writeJson(KEYS.booksIndex, index);
    return true;
}

function chapterStorageKey(translationId, bookId, chapter) {
    return `${translationId}.${String(bookId).toUpperCase()}.${Number(chapter)}`;
}

export function readCachedChapter(bookId, chapter, translationId) {
    if (!bookId || !chapter || !translationId) {
        return null;
    }

    const key = chapterStorageKey(translationId, bookId, chapter);
    const entry = readJson(`${KEYS.chapterPrefix}${key}`, null);
    if (!entry?.data?.chapter) {
        return null;
    }

    return entry;
}

export function writeCachedChapter(bookId, chapter, translationId, data, bookName = "") {
    if (!bookId || !chapter || !translationId || !data?.chapter) {
        return false;
    }

    const normalizedBook = String(bookId).toUpperCase();
    const chapterNum = Number(chapter);
    const key = chapterStorageKey(translationId, normalizedBook, chapterNum);
    const now = Date.now();

    const ok = writeJson(`${KEYS.chapterPrefix}${key}`, {
        at: now,
        translationId,
        bookId: normalizedBook,
        chapter: chapterNum,
        bookName: bookName || data?.book?.name || normalizedBook,
        data,
    });

    if (!ok) {
        return false;
    }

    const index = readJson(KEYS.chaptersIndex, []).filter((item) => item?.key !== key);
    index.unshift({
        key,
        translationId,
        bookId: normalizedBook,
        chapter: chapterNum,
        bookName: bookName || data?.book?.name || normalizedBook,
        at: now,
    });

    while (index.length > MAX_CACHED_CHAPTERS) {
        const evicted = index.pop();
        if (evicted?.key) {
            removeKey(`${KEYS.chapterPrefix}${evicted.key}`);
        }
    }

    writeJson(KEYS.chaptersIndex, index);
    return true;
}

export function listCachedChapters() {
    const index = readJson(KEYS.chaptersIndex, []);
    return Array.isArray(index) ? index : [];
}

export function isChapterCached(bookId, chapter, translationId) {
    if (!bookId || !chapter || !translationId) {
        return false;
    }
    const key = chapterStorageKey(translationId, bookId, chapter);
    return listCachedChapters().some((item) => item?.key === key);
}

export function getCachedChaptersForBook(bookId, translationId) {
    const normalizedBook = String(bookId || "").toUpperCase();
    const set = new Set();

    for (const item of listCachedChapters()) {
        if (item?.translationId === translationId && item?.bookId === normalizedBook) {
            set.add(Number(item.chapter));
        }
    }

    return set;
}

export function getCachedBooksForTranslation(translationId) {
    const counts = new Map();

    for (const item of listCachedChapters()) {
        if (item?.translationId === translationId && item?.bookId) {
            counts.set(item.bookId, (counts.get(item.bookId) || 0) + 1);
        }
    }

    return counts;
}

export function getCachedTranslationStats() {
    const counts = new Map();

    for (const item of listCachedChapters()) {
        if (item?.translationId) {
            counts.set(item.translationId, (counts.get(item.translationId) || 0) + 1);
        }
    }

    return counts;
}

/* -------------------------------------------------------------------------
 * Devotional cache
 * ---------------------------------------------------------------------- */

export function readCachedDevotional() {
    const entry = readJson(KEYS.devotional, null);
    if (!entry?.data?.devotional?.periods?.length) {
        return null;
    }
    return entry;
}

export function writeCachedDevotional(entry) {
    if (!entry?.data?.devotional?.periods?.length) {
        return false;
    }
    return writeJson(KEYS.devotional, entry);
}

export function clearStoredDevotional() {
    removeKey(KEYS.devotional);
}

/* -------------------------------------------------------------------------
 * AI conversations, messages & drafts
 * ---------------------------------------------------------------------- */

export function readCachedConversations() {
    const entry = readJson(KEYS.aiConversations, null);
    if (!entry || !Array.isArray(entry.conversations)) {
        return null;
    }
    return entry;
}

export function writeCachedConversations(conversations) {
    if (!Array.isArray(conversations)) {
        return false;
    }
    return writeJson(KEYS.aiConversations, {
        at: Date.now(),
        conversations,
    });
}

export function readCachedConversationMessages(conversationId) {
    const id = Number(conversationId);
    if (!id) {
        return null;
    }

    const entry = readJson(`${KEYS.aiMessagePrefix}${id}`, null);
    if (!entry || !Array.isArray(entry.messages)) {
        return null;
    }
    return entry;
}

export function writeCachedConversationMessages(conversationId, conversation, messages) {
    const id = Number(conversationId);
    if (!id || !Array.isArray(messages)) {
        return false;
    }

    const ok = writeJson(`${KEYS.aiMessagePrefix}${id}`, {
        at: Date.now(),
        conversation: conversation || { id, title: "Conversation" },
        messages,
    });

    if (!ok) {
        return false;
    }

    const index = readJson(KEYS.aiMessagesIndex, []).filter((item) => Number(item) !== id);
    index.unshift(id);

    while (index.length > MAX_CACHED_CONVERSATIONS) {
        const evicted = index.pop();
        if (evicted) {
            removeKey(`${KEYS.aiMessagePrefix}${evicted}`);
        }
    }

    writeJson(KEYS.aiMessagesIndex, index);
    return true;
}

export function removeCachedConversation(conversationId) {
    const id = Number(conversationId);
    if (!id) {
        return;
    }

    removeKey(`${KEYS.aiMessagePrefix}${id}`);
    const index = readJson(KEYS.aiMessagesIndex, []).filter((item) => Number(item) !== id);
    writeJson(KEYS.aiMessagesIndex, index);

    const listEntry = readCachedConversations();
    if (listEntry) {
        writeCachedConversations(
            listEntry.conversations.filter((item) => Number(item.id) !== id),
        );
    }

    clearAiDraft(id);
}

function aiDraftKey(conversationId) {
    const id = Number(conversationId);
    return id ? String(id) : "new";
}

export function readAiDraft(conversationId = null) {
    const drafts = readJson(KEYS.aiDrafts, {});
    const key = aiDraftKey(conversationId);
    return typeof drafts?.[key] === "string" ? drafts[key] : "";
}

export function writeAiDraft(conversationId, text) {
    const drafts = readJson(KEYS.aiDrafts, {}) || {};
    const key = aiDraftKey(conversationId);
    const value = String(text ?? "");

    if (!value.trim()) {
        if (key in drafts) {
            delete drafts[key];
            writeJson(KEYS.aiDrafts, drafts);
        }
        return;
    }

    drafts[key] = value;
    writeJson(KEYS.aiDrafts, drafts);
}

export function clearAiDraft(conversationId = null) {
    const drafts = readJson(KEYS.aiDrafts, {});
    if (!drafts || typeof drafts !== "object") {
        return;
    }

    const key = aiDraftKey(conversationId);
    if (key in drafts) {
        delete drafts[key];
        writeJson(KEYS.aiDrafts, drafts);
    }
}

/* -------------------------------------------------------------------------
 * Library collections (bookmarks, highlights, notes, reading_history)
 * ---------------------------------------------------------------------- */

export function readCachedLibrary(collection) {
    const entry = readJson(`${KEYS.libraryPrefix}${collection}`, null);
    if (!entry || !Array.isArray(entry.items)) {
        return null;
    }
    return entry;
}

export function writeCachedLibrary(collection, items, total = null) {
    if (!collection || !Array.isArray(items)) {
        return false;
    }

    return writeJson(`${KEYS.libraryPrefix}${collection}`, {
        at: Date.now(),
        total: total ?? items.length,
        items,
    });
}

export function updateCachedLibraryItem(collection, updater) {
    const current = readCachedLibrary(collection);
    const items = Array.isArray(current?.items) ? current.items.slice() : [];
    const nextItems = updater(items);

    if (Array.isArray(nextItems)) {
        writeCachedLibrary(collection, nextItems, nextItems.length);
    }
}

/* -------------------------------------------------------------------------
 * Unsaved note draft (prevents data loss on failure or offline)
 * ---------------------------------------------------------------------- */

export function readNoteDraft(noteId = null) {
    const draft = readJson(KEYS.noteDraft, null);
    if (!draft || typeof draft !== "object") {
        return null;
    }

    const expectedKey = noteId ? String(noteId) : "new";
    return draft.key === expectedKey ? draft : null;
}

export function writeNoteDraft(noteId, draftData) {
    if (!draftData) {
        return;
    }

    const key = noteId ? String(noteId) : "new";
    writeJson(KEYS.noteDraft, {
        key,
        at: Date.now(),
        ...draftData,
    });
}

export function clearNoteDraft(noteId = null) {
    if (noteId === null) {
        removeKey(KEYS.noteDraft);
        return;
    }

    const existing = readJson(KEYS.noteDraft, null);
    const key = noteId ? String(noteId) : "new";
    if (!existing || existing.key === key) {
        removeKey(KEYS.noteDraft);
    }
}

/* -------------------------------------------------------------------------
 * Pending local preferences (theme / font size / default translation)
 * ---------------------------------------------------------------------- */

export function readPendingPreferences() {
    const pending = readJson(KEYS.pendingPreferences, null);
    return pending && typeof pending === "object" ? pending : null;
}

export function writePendingPreferences(patch) {
    if (!patch || !Object.keys(patch).length) {
        removeKey(KEYS.pendingPreferences);
        return;
    }

    const existing = readPendingPreferences() || {};
    writeJson(KEYS.pendingPreferences, { ...existing, ...patch });
}

export function clearPendingPreferences() {
    removeKey(KEYS.pendingPreferences);
}
