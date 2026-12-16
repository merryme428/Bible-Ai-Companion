/*
 * Local packaged KJV Bible asset loader for Capacitor Android.
 *
 * Reads the complete 66-book Public Domain KJV dataset bundled inside the
 * Android APK assets (`/offline-bible/eng_kjv/`) with zero network requests.
 *
 * On the standalone website (non-native browser), this module stays inactive
 * so existing website behavior and API calls remain unaffected.
 */

const OFFLINE_KJV_BASE = "/offline-bible/eng_kjv";
const MAX_CACHED_BOOKS_IN_MEMORY = 8;

let manifestPromise = null;
let booksPromise = null;
let bundleUnavailable = false;
const bookCache = new Map();

export function isOfflineKjvEnabled() {
    if (bundleUnavailable || typeof window === "undefined") {
        return false;
    }

    return Boolean(
        window.Capacitor?.isNativePlatform?.()
        || window.__sheepsOfflineBibleEnabled,
    );
}

export function isTranslationBundledOffline(translationId) {
    return String(translationId || "") === "eng_kjv" && isOfflineKjvEnabled();
}

async function fetchLocalJson(relativePath) {
    const response = await fetch(`${OFFLINE_KJV_BASE}/${relativePath}`, {
        cache: "force-cache",
    });

    if (!response.ok) {
        throw new Error(`Offline Bible asset unavailable (${response.status}): ${relativePath}`);
    }

    return response.json();
}

export async function loadBundledKjvManifest() {
    if (!isOfflineKjvEnabled()) {
        return null;
    }

    if (!manifestPromise) {
        manifestPromise = fetchLocalJson("manifest.json").catch((error) => {
            manifestPromise = null;
            bundleUnavailable = true;
            throw error;
        });
    }

    return manifestPromise;
}

export async function loadBundledKjvBooks() {
    if (!isOfflineKjvEnabled()) {
        return null;
    }

    if (!booksPromise) {
        booksPromise = fetchLocalJson("books.json").catch((error) => {
            booksPromise = null;
            throw error;
        });
    }

    return booksPromise;
}

async function loadBundledKjvBook(bookId) {
    const code = String(bookId || "").toUpperCase();

    if (bookCache.has(code)) {
        const entry = bookCache.get(code);
        // Refresh LRU order.
        bookCache.delete(code);
        bookCache.set(code, entry);
        return entry;
    }

    const data = await fetchLocalJson(`${encodeURIComponent(code)}.json`);
    bookCache.set(code, data);

    while (bookCache.size > MAX_CACHED_BOOKS_IN_MEMORY) {
        const oldestKey = bookCache.keys().next().value;
        bookCache.delete(oldestKey);
    }

    return data;
}

export async function loadBundledKjvChapter(bookId, chapter) {
    if (!isOfflineKjvEnabled()) {
        return null;
    }

    const normalizedBook = String(bookId || "").toUpperCase();
    const chapterNum = Number(chapter);

    const [manifest, bookDoc] = await Promise.all([
        loadBundledKjvManifest(),
        loadBundledKjvBook(normalizedBook),
    ]);

    const chapterObj = bookDoc?.chapters?.[String(chapterNum)];
    if (!chapterObj) {
        throw new Error(`Chapter ${normalizedBook} ${chapterNum} not found in offline KJV bundle.`);
    }

    return {
        translation: manifest.translation,
        book: bookDoc.book,
        chapter: chapterObj,
        _cacheMeta: {
            fromCache: true,
            bundledOffline: true,
            cachedAt: 0,
        },
    };
}

export function _resetOfflineBibleForTests() {
    manifestPromise = null;
    booksPromise = null;
    bundleUnavailable = false;
    bookCache.clear();
}
