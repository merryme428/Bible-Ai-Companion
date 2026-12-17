import { api, savePreferences } from "../api.js";
import {
    canUseApi,
    getConnectivity,
    isDeviceOffline,
    subscribeConnectivity,
} from "../connectivity.js";
import {
    adjacentChapter,
    aiDraftForPassage,
    bookOptions,
    chapterBlocks,
    chapterOptions,
    DEFAULT_TRANSLATION,
    getBooks,
    getCachedBooksForTranslation,
    getCachedChaptersForBook,
    getCachedTranslationStats,
    getChapter,
    getSelectedTranslation,
    getTranslations,
    isOfflineKjvEnabled,
    isTranslationBundledOffline,
    listCachedChapters,
    referenceLabel,
    setSelectedTranslation,
    translationLabel,
    translationName,
    verseKey,
} from "../data.js";
import { openNoteDialog } from "../note-dialog.js";
import { iconSvg } from "../icons.js";
import {
    readCachedLibrary,
    updateCachedLibraryItem,
    writeCachedLibrary,
} from "../storage.js";
import {
    closeDialog,
    escapeHtml,
    errorView,
    HIGHLIGHT_COLORS,
    openDialog,
    safeHighlightColor,
    setBusy,
    setFormError,
    toast,
} from "../ui.js";

const recordedChapters = new Set();

function readHref(bookId, chapter, translationId) {
    const base = `#/read/${encodeURIComponent(bookId)}/${Number(chapter)}`;

    return translationId
        ? `${base}?translation=${encodeURIComponent(translationId)}`
        : base;
}

function safeUrl(value) {
    try {
        const url = new URL(String(value || ""), window.location.href);
        return ["http:", "https:"].includes(url.protocol) ? url.href : "";
    } catch (error) {
        return "";
    }
}

function renderAttribution(translation) {
    const name = translation.englishName
        || translation.fullName
        || translation.name
        || translation.id;
    const license = translation.license || {};
    const licenseUrl = safeUrl(translation.licenseUrl || translation.website);
    const summaryParts = [];

    if (license.publicDomain) {
        summaryParts.push("Public domain");
    } else {
        if (license.commercialUse === "allowed") {
            summaryParts.push("Commercial use allowed");
        }
        if (license.derivatives === "allowed") {
            summaryParts.push("Derivatives allowed");
        }
    }

    const attribution = translation.attributionRequired
        ? translation.attributionText || name
        : "";

    return `
        <footer class="reader-attribution">
            <span class="reader-attribution-name">
                ${escapeHtml(name)}
                ${translation.shortName ? `(${escapeHtml(translation.shortName)})` : ""}
                · ${escapeHtml(translation.languageEnglishName || translation.language || "")}
            </span>
            ${attribution ? `<span>Attribution: ${escapeHtml(attribution)}</span>` : ""}
            ${summaryParts.length ? `<span>${escapeHtml(summaryParts.join(" · "))}</span>` : ""}
            ${licenseUrl ? `<a href="${escapeHtml(licenseUrl)}" target="_blank" rel="noopener noreferrer">License and copyright</a>` : ""}
        </footer>
    `;
}

function chapterMarkMap(records, bookId, chapter, translationId) {
    const map = new Map();

    for (const record of records || []) {
        if (
            String(record.book_id) === bookId
            && Number(record.chapter_number) === Number(chapter)
            && String(record.translation_code || DEFAULT_TRANSLATION) === translationId
        ) {
            map.set(
                verseKey(bookId, chapter, record.verse_number),
                record,
            );
        }
    }

    return map;
}

async function loadChapterMarks(bookId, chapter, translationId) {
    const cachedBookmarks = readCachedLibrary("bookmarks")?.items || [];
    const cachedHighlights = readCachedLibrary("highlights")?.items || [];

    if (!canUseApi()) {
        return {
            bookmarks: chapterMarkMap(cachedBookmarks, bookId, chapter, translationId),
            highlights: chapterMarkMap(cachedHighlights, bookId, chapter, translationId),
        };
    }

    const [bookmarks, highlights] = await Promise.allSettled([
        api.get("/api/bookmarks/?limit=500"),
        api.get("/api/highlights/?limit=500"),
    ]);

    const bookmarkList = bookmarks.status === "fulfilled"
        ? (bookmarks.value.bookmarks || [])
        : cachedBookmarks;
    const highlightList = highlights.status === "fulfilled"
        ? (highlights.value.highlights || [])
        : cachedHighlights;

    if (bookmarks.status === "fulfilled") {
        writeCachedLibrary("bookmarks", bookmarkList, bookmarks.value.total);
    }

    if (highlights.status === "fulfilled") {
        writeCachedLibrary("highlights", highlightList, highlights.value.total);
    }

    return {
        bookmarks: chapterMarkMap(bookmarkList, bookId, chapter, translationId),
        highlights: chapterMarkMap(highlightList, bookId, chapter, translationId),
    };
}

function renderBlocks(blocks) {
    return blocks
        .map((block) => {
            if (block.type === "verse") {
                return `
                    <div class="verse" data-verse="${block.number}">
                        <span class="verse-num" aria-hidden="true">${block.number}</span>
                        <span class="verse-text">${escapeHtml(block.text)}</span>
                        <span class="verse-mark" aria-hidden="true" hidden>${iconSvg("bookmarkFilled", { size: 14 })}</span>
                        <button
                            class="verse-action"
                            type="button"
                            data-verse="${block.number}"
                            aria-label="Open actions for verse ${block.number}"
                        >${iconSvg("moreHorizontal", { size: 16 })}</button>
                    </div>
                `;
            }

            if (block.type === "break") {
                return '<div class="reader-break" aria-hidden="true"></div>';
            }

            if (block.type === "subtitle") {
                return `<p class="reader-subtitle">${escapeHtml(block.text)}</p>`;
            }

            if (block.type === "heading") {
                return `<h3 class="reader-heading">${escapeHtml(block.text)}</h3>`;
            }

            return `<p class="reader-text">${escapeHtml(block.text)}</p>`;
        })
        .join("");
}

function renderSavedChaptersQuickLinks(translationsById = {}) {
    const cached = listCachedChapters().slice(0, 8);
    const hasBundledKjv = isOfflineKjvEnabled();
    if (!cached.length && !hasBundledKjv) {
        return "";
    }

    const chips = [];

    if (hasBundledKjv) {
        chips.push(`
            <a
                class="saved-chapter-chip"
                href="${readHref("JHN", 3, DEFAULT_TRANSLATION)}"
            >
                <span>King James Version (all 66 books)</span>
                <small>KJV</small>
            </a>
        `);
    }

    for (const entry of cached) {
        const meta = translationsById[entry.translationId];
        const abbr = meta
            ? translationLabel(meta)
            : (entry.translationId === DEFAULT_TRANSLATION ? "KJV" : entry.translationId);
        const label = `${entry.bookName || entry.bookId} ${entry.chapter}`;

        chips.push(`
            <a
                class="saved-chapter-chip"
                href="${readHref(entry.bookId, entry.chapter, entry.translationId)}"
            >
                <span>${escapeHtml(label)}</span>
                <small>${escapeHtml(abbr)}</small>
            </a>
        `);
    }

    return `
        <div class="reader-saved-list">
            <span class="eyebrow">AVAILABLE OFFLINE ON THIS DEVICE</span>
            <div class="saved-chapter-chips">${chips.join("")}</div>
        </div>
    `;
}

function renderReaderOfflineState({
    title,
    message,
    translationsById = {},
    showRetry = false,
}) {
    return `
        <div class="reader-offline-card" role="status">
            <div class="reader-offline-icon" aria-hidden="true">${iconSvg("bookOpen", { size: 22 })}</div>
            <h3>${escapeHtml(title)}</h3>
            <p>${escapeHtml(message)}</p>
            ${
                showRetry
                    ? '<div class="reader-offline-actions"><button class="button button-ghost" type="button" data-retry>Try again</button></div>'
                    : ""
            }
            ${renderSavedChaptersQuickLinks(translationsById)}
        </div>
    `;
}

export default async function renderReader(root, ctx, route) {
    const requestedBook = String(route.segments[1] || "JHN").toUpperCase();
    const requestedChapter = Number.parseInt(route.segments[2] || "3", 10) || 1;

    let translationsData;

    try {
        translationsData = await getTranslations();
    } catch (error) {
        const offline = isDeviceOffline() || ["offline", "network", "timeout"].includes(error?.kind);

        if (offline) {
            root.innerHTML = renderReaderOfflineState({
                title: isDeviceOffline()
                    ? "Bible reading isn't saved on this device yet"
                    : "Unable to reach the Bible catalog right now",
                message: isDeviceOffline()
                    ? "Connect to the internet once to open a chapter. Chapters and translations you read are saved locally for offline reading."
                    : "Sheep's will reload automatically once the connection returns.",
                showRetry: !isDeviceOffline(),
            });
            root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
            const unsub = subscribeConnectivity((info) => {
                if (ctx.isCurrent() && info.status === "online") {
                    ctx.refresh();
                }
            });
            return () => unsub();
        }

        root.innerHTML = errorView(
            error.message || "Unable to load the Bible translation list.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    if (!ctx.isCurrent()) {
        return;
    }

    const requestedTranslation = route.query.get("translation")
        || getSelectedTranslation();
    const translation = translationsData.byId[requestedTranslation];

    if (!translation) {
        const fallbackId = translationsData.byId[translationsData.defaultTranslation]
            ? translationsData.defaultTranslation
            : translationsData.translations[0]?.id;

        root.innerHTML = errorView(
            `The Bible translation “${requestedTranslation}” is not available.`,
            fallbackId
                ? `<a class="button button-primary" href="#/read/${encodeURIComponent(requestedBook)}/${Number(requestedChapter)}?translation=${encodeURIComponent(fallbackId)}">Open an available translation</a>`
                : "",
        );
        return;
    }

    setSelectedTranslation(translation.id);

    if (canUseApi()) {
        savePreferences({ default_translation: translation.id }).catch(() => {
            /* The local selection still works for this visit. */
        });
    }

    let booksData;

    try {
        booksData = await getBooks(translation.id);
    } catch (error) {
        const offline = isDeviceOffline() || ["offline", "network", "timeout"].includes(error?.kind);

        if (offline) {
            root.innerHTML = renderReaderOfflineState({
                title: `${translationName(translation)} isn't saved offline yet`,
                message: isDeviceOffline()
                    ? "Only translations you have previously opened are saved on this device. Connect to the internet to load this translation, or choose a saved chapter below."
                    : "Unable to load this translation right now. It will retry automatically once reconnected.",
                translationsById: translationsData.byId,
                showRetry: !isDeviceOffline(),
            });
            root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
            const unsub = subscribeConnectivity((info) => {
                if (ctx.isCurrent() && info.status === "online") {
                    ctx.refresh();
                }
            });
            return () => unsub();
        }

        root.innerHTML = errorView(
            error.message || "Unable to load the Bible book list.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    if (!ctx.isCurrent()) {
        return;
    }

    const books = booksData.books;
    const book = booksData.byId[requestedBook];

    if (!book) {
        root.innerHTML = errorView(
            `“${requestedBook}” is not a recognised Bible book.`,
            `<a class="button button-primary" href="${readHref("JHN", 3, translation.id)}">Open John 3</a>`,
        );
        return;
    }

    const totalChapters = Math.max(1, Number(book.numberOfChapters) || 1);
    const chapter = Math.min(Math.max(1, requestedChapter), totalChapters);

    if (chapter !== requestedChapter) {
        ctx.navigate(readHref(book.id, chapter, translation.id));
        return;
    }

    const previous = adjacentChapter(books, book.id, chapter, -1);
    const next = adjacentChapter(books, book.id, chapter, 1);

    const languages = [...new Map(
        translationsData.translations.map((item) => [
            item.language || "",
            item.languageEnglishName || item.languageName || item.language || "Unknown",
        ]),
    )].sort((a, b) => a[1].localeCompare(b[1]));

    const prevLabel = previous
        ? referenceLabel(booksData.byId, previous.bookId, previous.chapter)
        : "";
    const nextLabel = next
        ? referenceLabel(booksData.byId, next.bookId, next.chapter)
        : "";

    root.innerHTML = `
        <div class="reader-shell">
            <header class="view-head reader-view-head">
                <div>
                    <span class="eyebrow">SCRIPTURE · ${escapeHtml(translationLabel(translation))}</span>
                    <h1><span class="accent">${escapeHtml(book.name)}</span> ${chapter}</h1>
                    <p class="view-sub" id="reader-subtitle">Opening the chapter…</p>
                </div>

                <div class="view-actions">
                    <a class="button button-ghost" href="#/ai?draft=${encodeURIComponent(
                        `Help me understand ${book.name} ${chapter} as a whole.`,
                    )}">
                        ${iconSvg("sparkles", { size: 15 })}
                        <span>Ask AI about chapter</span>
                    </a>
                </div>
            </header>

            <div class="reader-toolbar">
                <div class="reader-selects">
                    <div class="select-field book-field">
                        <label for="book-toggle" id="book-field-label">Book</label>
                        <select id="reader-book" class="visually-hidden-select" tabindex="-1" aria-hidden="true">${bookOptions(books, book.id)}</select>
                        <button
                            type="button"
                            class="picker-toggle"
                            id="book-toggle"
                            aria-haspopup="listbox"
                            aria-expanded="false"
                            aria-labelledby="book-field-label book-toggle"
                        >
                            <span class="picker-toggle-label">${escapeHtml(book.name)}</span>
                            <span class="translation-toggle-caret" aria-hidden="true">${iconSvg("chevronDown", { size: 15 })}</span>
                        </button>

                        <div class="picker-panel book-panel" id="book-panel" hidden>
                            <div class="picker-panel-head">
                                <strong>Choose Book</strong>
                                <button type="button" class="picker-sheet-close" data-close-picker aria-label="Close book picker">${iconSvg("x", { size: 16 })}</button>
                            </div>
                            <label class="translation-search-field search-input-wrap">
                                <span class="visually-hidden">Search Bible books</span>
                                ${iconSvg("search", { size: 15, className: "search-input-icon" })}
                                <input
                                    type="search"
                                    id="book-search"
                                    placeholder="Search 66 books…"
                                    autocomplete="off"
                                >
                            </label>

                            <div
                                class="translation-options picker-options"
                                id="book-options"
                                role="listbox"
                                aria-label="Bible books"
                            ></div>
                        </div>
                    </div>

                    <div class="select-field chapter-field">
                        <label for="chapter-toggle" id="chapter-field-label">Chapter</label>
                        <select id="reader-chapter" class="visually-hidden-select" tabindex="-1" aria-hidden="true">${chapterOptions(book, chapter)}</select>
                        <button
                            type="button"
                            class="picker-toggle"
                            id="chapter-toggle"
                            aria-haspopup="listbox"
                            aria-expanded="false"
                            aria-labelledby="chapter-field-label chapter-toggle"
                        >
                            <span class="picker-toggle-label">Ch. ${chapter}</span>
                            <span class="translation-toggle-caret" aria-hidden="true">${iconSvg("chevronDown", { size: 15 })}</span>
                        </button>

                        <div class="picker-panel chapter-panel" id="chapter-panel" hidden>
                            <div class="picker-panel-head" id="chapter-panel-head">
                                <strong>${escapeHtml(book.name)}</strong>
                                <span>${totalChapters} ${totalChapters === 1 ? "chapter" : "chapters"}</span>
                            </div>

                            <div
                                class="chapter-grid"
                                id="chapter-options"
                                role="listbox"
                                aria-label="Chapters in ${escapeHtml(book.name)}"
                            ></div>
                        </div>
                    </div>

                    <div class="select-field translation-field">
                        <span id="translation-field-label">Translation</span>
                        <button
                            type="button"
                            class="translation-toggle"
                            id="translation-toggle"
                            aria-haspopup="listbox"
                            aria-expanded="false"
                            aria-labelledby="translation-field-label translation-toggle"
                        >
                            <span class="translation-toggle-main">${escapeHtml(translationLabel(translation))}</span>
                            <span class="translation-toggle-name">${escapeHtml(translationName(translation))}</span>
                            <span class="translation-toggle-caret" aria-hidden="true">${iconSvg("chevronDown", { size: 15 })}</span>
                        </button>

                        <div class="picker-panel translation-panel" id="translation-panel" hidden>
                            <div class="picker-panel-head">
                                <strong>Bible Version</strong>
                                <button type="button" class="picker-sheet-close" data-close-picker aria-label="Close translation picker">${iconSvg("x", { size: 16 })}</button>
                            </div>
                            <p class="picker-offline-hint" id="translation-offline-hint" hidden>
                                Only translations with saved chapters are available offline.
                            </p>

                            <label class="translation-search-field search-input-wrap">
                                <span class="visually-hidden">Search translations</span>
                                ${iconSvg("search", { size: 15, className: "search-input-icon" })}
                                <input
                                    type="search"
                                    id="translation-search"
                                    placeholder="Search by name or language…"
                                    autocomplete="off"
                                >
                            </label>

                            <label class="translation-language-field">
                                <span class="visually-hidden">Filter by language</span>
                                <select id="translation-language">
                                    <option value="">All languages</option>
                                    ${languages.map(([code, label]) => (
                                        `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`
                                    )).join("")}
                                </select>
                            </label>

                            <div
                                class="translation-options"
                                id="translation-options"
                                role="listbox"
                                aria-label="Bible translations"
                            ></div>
                        </div>
                    </div>
                </div>

                <div class="reader-pager">
                    <div class="text-size-slot" data-text-size-slot></div>
                    <div class="reader-pager-nav">
                        <button
                            type="button"
                            class="icon-button"
                            id="reader-prev"
                            aria-label="Previous chapter"
                            title="${prevLabel ? `Previous: ${escapeHtml(prevLabel)}` : "Previous chapter"}"
                            ${previous ? "" : "disabled"}
                        >${iconSvg("chevronLeft", { size: 17 })}</button>
                        <button
                            type="button"
                            class="icon-button"
                            id="reader-next"
                            aria-label="Next chapter"
                            title="${nextLabel ? `Next: ${escapeHtml(nextLabel)}` : "Next chapter"}"
                            ${next ? "" : "disabled"}
                        >${iconSvg("chevronRight", { size: 17 })}</button>
                    </div>
                </div>
            </div>

            <p class="reader-hint" id="reader-hint">
                Tap any verse to bookmark, highlight, take a note, or ask Sheep's about it.
            </p>

            <section class="reader-card" id="reader-content" aria-live="polite">
                <div class="view-loading" role="status">
                    <span class="spinner" aria-hidden="true"></span>
                    <span>Loading ${escapeHtml(book.name)} ${chapter}…</span>
                </div>
            </section>
        </div>

        <div class="picker-backdrop" id="reader-picker-backdrop" hidden></div>

        <div class="verse-actions" id="verse-actions" hidden>
            <div class="verse-actions-ref">
                <span class="eyebrow">SELECTED VERSE</span>
                <strong id="verse-actions-ref"></strong>
            </div>

            <div class="verse-actions-buttons">
                <button type="button" class="button button-ghost" id="verse-bookmark">${iconSvg("bookmark", { size: 15 })}<span>Bookmark</span></button>
                <button type="button" class="button button-ghost" id="verse-highlight">${iconSvg("highlighter", { size: 15 })}<span>Highlight</span></button>
                <button type="button" class="button button-ghost" id="verse-note">${iconSvg("notebook", { size: 15 })}<span>Note</span></button>
                <button type="button" class="button button-primary" id="verse-ai">${iconSvg("sparkles", { size: 15 })}<span>Ask AI</span></button>
                <button
                    type="button"
                    class="icon-button"
                    id="verse-close"
                    aria-label="Close verse actions"
                >${iconSvg("x", { size: 16 })}</button>
            </div>
        </div>
    `;

    ctx.mountTextSizeControl?.(root.querySelector("[data-text-size-slot]"));

    const content = document.getElementById("reader-content");
    const subtitle = document.getElementById("reader-subtitle");
    const actions = document.getElementById("verse-actions");
    const actionsReference = document.getElementById("verse-actions-ref");
    const bookmarkButton = document.getElementById("verse-bookmark");
    const highlightButton = document.getElementById("verse-highlight");
    const noteButton = document.getElementById("verse-note");
    const aiButton = document.getElementById("verse-ai");
    const closeButton = document.getElementById("verse-close");

    const bookSelect = document.getElementById("reader-book");
    const chapterSelect = document.getElementById("reader-chapter");
    const bookToggle = document.getElementById("book-toggle");
    const bookPanel = document.getElementById("book-panel");
    const bookSearch = document.getElementById("book-search");
    const bookOptionsList = document.getElementById("book-options");
    const chapterToggle = document.getElementById("chapter-toggle");
    const chapterPanel = document.getElementById("chapter-panel");
    const chapterPanelHead = document.getElementById("chapter-panel-head");
    const chapterOptionsGrid = document.getElementById("chapter-options");
    const prevButton = document.getElementById("reader-prev");
    const nextButton = document.getElementById("reader-next");

    const translationToggle = document.getElementById("translation-toggle");
    const translationPanel = document.getElementById("translation-panel");
    const translationOfflineHint = document.getElementById("translation-offline-hint");
    const translationSearch = document.getElementById("translation-search");
    const translationLanguage = document.getElementById("translation-language");
    const translationOptions = document.getElementById("translation-options");
    const pickerBackdrop = document.getElementById("reader-picker-backdrop");

    const translationFilter = {
        search: "",
        language: "",
    };

    let bookQuery = "";

    function syncPickerBackdrop() {
        if (!pickerBackdrop) {
            return;
        }
        const anyOpen = !bookPanel.hidden || !chapterPanel.hidden || !translationPanel.hidden;
        pickerBackdrop.hidden = !anyOpen;
    }

    function closeReaderPanels(except = null) {
        if (except !== "book" && bookPanel && !bookPanel.hidden) {
            bookPanel.hidden = true;
            bookToggle?.setAttribute("aria-expanded", "false");
        }

        if (except !== "chapter" && chapterPanel && !chapterPanel.hidden) {
            chapterPanel.hidden = true;
            chapterToggle?.setAttribute("aria-expanded", "false");
        }

        if (except !== "translation" && translationPanel && !translationPanel.hidden) {
            translationPanel.hidden = true;
            translationToggle?.setAttribute("aria-expanded", "false");
        }

        syncPickerBackdrop();
    }

    function renderBookOptions() {
        const offline = isDeviceOffline();
        const bundledAll = isTranslationBundledOffline(translation.id);
        const cachedCounts = bundledAll ? new Map() : getCachedBooksForTranslation(translation.id);
        const query = bookQuery.trim().toLowerCase();
        const matches = query
            ? books.filter((item) => [
                item.name,
                item.commonName,
                item.title,
                item.id,
            ].some((value) => String(value || "").toLowerCase().includes(query)))
            : books;

        if (!matches.length) {
            bookOptionsList.innerHTML = '<p class="translation-empty">No books match your search.</p>';
            return;
        }

        bookOptionsList.innerHTML = matches
            .map((item) => {
                const selected = item.id === book.id;
                const chaptersCount = Math.max(1, Number(item.numberOfChapters) || 1);
                const savedCount = bundledAll ? chaptersCount : (cachedCounts.get(item.id) || 0);
                const uncachedOffline = offline && !bundledAll && savedCount === 0;
                const metaText = bundledAll
                    ? `${chaptersCount} ch`
                    : (savedCount > 0 ? `${savedCount} saved · ${chaptersCount} ch` : `${chaptersCount} ch`);

                return `
                    <button
                        type="button"
                        class="translation-option book-option${selected ? " is-selected" : ""}${!bundledAll && savedCount > 0 ? " is-cached" : ""}${uncachedOffline ? " is-uncached-offline" : ""}"
                        role="option"
                        aria-selected="${selected ? "true" : "false"}"
                        data-book-id="${escapeHtml(item.id)}"
                    >
                        <span class="book-option-name">${escapeHtml(item.name)}</span>
                        <span class="book-option-meta">${escapeHtml(metaText)}</span>
                    </button>
                `;
            })
            .join("");
    }

    function renderChapterOptions() {
        const offline = isDeviceOffline();
        const bundledAll = isTranslationBundledOffline(translation.id);
        const cachedSet = bundledAll ? null : getCachedChaptersForBook(book.id, translation.id);

        if (chapterPanelHead) {
            let summary;
            if (bundledAll) {
                summary = offline
                    ? `${totalChapters} ${totalChapters === 1 ? "chapter" : "chapters"} · available offline`
                    : `${totalChapters} ${totalChapters === 1 ? "chapter" : "chapters"}`;
            } else if (offline) {
                summary = `${cachedSet.size} of ${totalChapters} saved offline`;
            } else if (cachedSet.size > 0) {
                summary = `${totalChapters} chapters · ${cachedSet.size} saved`;
            } else {
                summary = `${totalChapters} ${totalChapters === 1 ? "chapter" : "chapters"}`;
            }

            chapterPanelHead.innerHTML = `
                <div>
                    <strong>${escapeHtml(book.name)}</strong>
                    <span class="picker-panel-sub">${escapeHtml(summary)}</span>
                </div>
                <button type="button" class="picker-sheet-close" data-close-picker aria-label="Close chapter picker">${iconSvg("x", { size: 16 })}</button>
            `;
        }

        const items = [];

        for (let num = 1; num <= totalChapters; num += 1) {
            const selected = num === chapter;
            const cached = bundledAll || cachedSet.has(num);
            const uncachedOffline = offline && !cached;
            const classes = [
                "chapter-option",
                selected ? "is-selected" : "",
                !bundledAll && cached ? "is-cached" : "",
                uncachedOffline ? "is-uncached-offline" : "",
            ].filter(Boolean).join(" ");

            const title = bundledAll
                ? `Chapter ${num} (available offline)`
                : (cached
                    ? `Chapter ${num} (saved offline)`
                    : (offline ? `Chapter ${num} (not saved offline)` : `Chapter ${num}`));

            items.push(`
                <button
                    type="button"
                    class="${classes}"
                    role="option"
                    aria-selected="${selected ? "true" : "false"}"
                    data-chapter-num="${num}"
                    title="${escapeHtml(title)}"
                >${num}</button>
            `);
        }

        chapterOptionsGrid.innerHTML = items.join("");
    }

    function setBookPanelOpen(open) {
        if (open) {
            closeReaderPanels("book");
            ctx.closeTextSizePanel?.();
        }

        bookPanel.hidden = !open;
        bookToggle.setAttribute("aria-expanded", String(open));
        syncPickerBackdrop();

        if (open) {
            bookQuery = "";
            bookSearch.value = "";
            renderBookOptions();
            bookPanel.querySelector(".book-option.is-selected")?.scrollIntoView({
                block: "nearest",
            });
            bookSearch.focus();
        }
    }

    function setChapterPanelOpen(open) {
        if (open) {
            closeReaderPanels("chapter");
            ctx.closeTextSizePanel?.();
        }

        chapterPanel.hidden = !open;
        chapterToggle.setAttribute("aria-expanded", String(open));
        syncPickerBackdrop();

        if (open) {
            renderChapterOptions();
            chapterPanel.querySelector(".chapter-option.is-selected")?.scrollIntoView({
                block: "nearest",
            });
        }
    }

    function translationMatches(item) {
        if (translationFilter.language && item.language !== translationFilter.language) {
            return false;
        }

        const query = translationFilter.search.trim().toLowerCase();

        if (!query) {
            return true;
        }

        return [
            item.name,
            item.englishName,
            item.fullName,
            item.shortName,
            item.abbreviation,
            item.id,
            item.language,
            item.languageName,
            item.languageEnglishName,
        ].some((value) => String(value || "").toLowerCase().includes(query));
    }

    function renderTranslationOptions() {
        const offline = isDeviceOffline();
        const cachedStats = getCachedTranslationStats();

        if (translationOfflineHint) {
            translationOfflineHint.hidden = !offline;
            if (offline) {
                translationOfflineHint.textContent = isOfflineKjvEnabled()
                    ? "KJV (all 66 books) is available offline. Other translations require saved chapters or an internet connection."
                    : "Only translations with saved chapters are available offline.";
            }
        }

        const matches = translationsData.translations
            .filter(translationMatches)
            .slice()
            .sort((a, b) => {
                const aBundled = isTranslationBundledOffline(a.id) ? 1 : 0;
                const bBundled = isTranslationBundledOffline(b.id) ? 1 : 0;
                if (offline && aBundled !== bBundled) {
                    return bBundled - aBundled;
                }
                if (!offline) {
                    return 0;
                }
                const aSaved = cachedStats.get(a.id) || 0;
                const bSaved = cachedStats.get(b.id) || 0;
                if (Boolean(aSaved) !== Boolean(bSaved)) {
                    return bSaved - aSaved;
                }
                return 0;
            });

        if (!matches.length) {
            translationOptions.innerHTML = '<p class="translation-empty">No translations match your search.</p>';
            return;
        }

        translationOptions.innerHTML = matches
            .map((item) => {
                const selected = item.id === translation.id;
                const bundled = isTranslationBundledOffline(item.id);
                const savedChapters = cachedStats.get(item.id) || 0;
                const uncachedOffline = offline && !bundled && savedChapters === 0;
                const nativeName = item.name && item.name !== item.englishName
                    ? ` · ${item.name}`
                    : "";
                const language = item.languageEnglishName || item.languageName || item.language || "";
                const badge = bundled
                    ? '<span class="cached-pill">Offline · 66 books</span>'
                    : (savedChapters > 0
                        ? `<span class="cached-pill">${savedChapters} ch saved</span>`
                        : (offline ? '<span class="cached-pill is-online-only">Online only</span>' : ""));

                return `
                    <button
                        type="button"
                        class="translation-option${selected ? " is-selected" : ""}${uncachedOffline ? " is-uncached-offline" : ""}"
                        role="option"
                        aria-selected="${selected ? "true" : "false"}"
                        data-translation="${escapeHtml(item.id)}"
                    >
                        <span class="translation-option-abbr">${escapeHtml(translationLabel(item))}</span>
                        <span class="translation-option-info">
                            <span class="translation-option-row">
                                <strong>${escapeHtml(translationName(item))}</strong>
                                ${badge}
                            </span>
                            <span>${escapeHtml(language)}${escapeHtml(nativeName)}</span>
                        </span>
                    </button>
                `;
            })
            .join("");
    }

    function setTranslationPanelOpen(open) {
        if (open) {
            closeReaderPanels("translation");
            ctx.closeTextSizePanel?.();
        }

        translationPanel.hidden = !open;
        translationToggle.setAttribute("aria-expanded", String(open));
        syncPickerBackdrop();

        if (open) {
            renderTranslationOptions();
            translationSearch.focus();
        }
    }

    function selectTranslation(translationId) {
        if (!translationsData.byId[translationId]) {
            return;
        }

        setSelectedTranslation(translationId);
        setTranslationPanelOpen(false);

        if (canUseApi()) {
            savePreferences({ default_translation: translationId }).catch(() => {
                /* The local selection still works for this visit. */
            });
        }

        ctx.navigate(readHref(book.id, chapter, translationId));
    }

    bookToggle.onclick = () => {
        setBookPanelOpen(bookPanel.hidden);
    };

    bookSearch.addEventListener("input", () => {
        bookQuery = bookSearch.value;
        renderBookOptions();
    });

    bookOptionsList.addEventListener("click", (event) => {
        const option = event.target.closest("[data-book-id]");

        if (option) {
            const nextBookId = option.dataset.bookId;
            setBookPanelOpen(false);
            if (nextBookId && nextBookId !== book.id) {
                ctx.navigate(readHref(nextBookId, 1, translation.id));
            }
        }
    });

    chapterToggle.onclick = () => {
        setChapterPanelOpen(chapterPanel.hidden);
    };

    chapterOptionsGrid.addEventListener("click", (event) => {
        const option = event.target.closest("[data-chapter-num]");

        if (option) {
            const nextChapter = Number(option.dataset.chapterNum);
            setChapterPanelOpen(false);
            if (nextChapter && nextChapter !== chapter) {
                ctx.navigate(readHref(book.id, nextChapter, translation.id));
            }
        }
    });

    translationToggle.onclick = () => {
        setTranslationPanelOpen(translationPanel.hidden);
    };

    translationSearch.addEventListener("input", () => {
        translationFilter.search = translationSearch.value;
        renderTranslationOptions();
    });

    translationLanguage.addEventListener("change", () => {
        translationFilter.language = translationLanguage.value;
        renderTranslationOptions();
    });

    translationOptions.addEventListener("click", (event) => {
        const option = event.target.closest("[data-translation]");

        if (option) {
            selectTranslation(option.dataset.translation);
        }
    });

    const onDocumentClick = (event) => {
        if (event.target.closest("[data-close-picker]") || event.target === pickerBackdrop) {
            closeReaderPanels();
            return;
        }

        if (!bookPanel.hidden && !event.target.closest(".book-field")) {
            setBookPanelOpen(false);
        }

        if (!chapterPanel.hidden && !event.target.closest(".chapter-field")) {
            setChapterPanelOpen(false);
        }

        if (
            !translationPanel.hidden
            && !event.target.closest(".translation-field")
        ) {
            setTranslationPanelOpen(false);
        }
    };

    document.addEventListener("click", onDocumentClick);

    bookSelect.onchange = () => {
        ctx.navigate(readHref(bookSelect.value, 1, translation.id));
    };

    chapterSelect.onchange = () => {
        ctx.navigate(readHref(book.id, chapterSelect.value, translation.id));
    };

    prevButton.onclick = () => {
        if (previous) {
            ctx.navigate(readHref(previous.bookId, previous.chapter, translation.id));
        }
    };

    nextButton.onclick = () => {
        if (next) {
            ctx.navigate(readHref(next.bookId, next.chapter, translation.id));
        }
    };

    let data;
    let chapterMissingOffline = false;
    const marksPromise = loadChapterMarks(book.id, chapter, translation.id);

    try {
        data = await getChapter(book.id, chapter, translation.id, {
            signal: ctx.signal,
            bookName: book.name,
        });
    } catch (error) {
        if (ctx.signal.aborted || !ctx.isCurrent()) {
            document.removeEventListener("click", onDocumentClick);
            return;
        }

        const offline = isDeviceOffline() || ["offline", "network", "timeout"].includes(error?.kind);

        if (offline) {
            chapterMissingOffline = true;
            if (subtitle) {
                subtitle.textContent = isDeviceOffline()
                    ? `${translationName(translation)} (${translationLabel(translation)}) · Not saved offline`
                    : `${translationName(translation)} (${translationLabel(translation)}) · Waiting to reconnect`;
            }

            content.innerHTML = renderReaderOfflineState({
                title: isDeviceOffline()
                    ? `${book.name} ${chapter} isn't saved offline yet`
                    : `Unable to load ${book.name} ${chapter} right now`,
                message: isDeviceOffline()
                    ? "Connect to the internet to read this chapter. Any chapter you open is automatically saved on this device."
                    : "Sheep's couldn't reach the server right now. This chapter will load automatically once reconnected.",
                translationsById: translationsData.byId,
                showRetry: !isDeviceOffline(),
            });

            content.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());

            const unsubMissing = subscribeConnectivity((info) => {
                if (!ctx.isCurrent()) {
                    return;
                }
                if (info.status === "online" && chapterMissingOffline) {
                    ctx.refresh();
                }
            });

            return () => {
                unsubMissing();
                document.removeEventListener("click", onDocumentClick);
            };
        }

        if (subtitle) {
            subtitle.textContent = "The chapter could not be loaded.";
        }

        content.innerHTML = errorView(
            error.message || "Unable to load this chapter.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );

        content.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return () => {
            document.removeEventListener("click", onDocumentClick);
        };
    }

    const marks = await marksPromise;

    if (!ctx.isCurrent()) {
        document.removeEventListener("click", onDocumentClick);
        return;
    }

    const blocks = chapterBlocks(data);
    const verses = blocks.filter((block) => block.type === "verse");
    const verseTexts = new Map(verses.map((verse) => [verse.number, verse.text]));

    const state = {
        selected: null,
        bookmarks: marks.bookmarks,
        highlights: marks.highlights,
        verseTexts,
        highlightTarget: null,
        highlightChoice: "sage",
    };

    const isOfflineCachedView = Boolean(data?._cacheMeta?.fromCache && !getConnectivity().isOnline);
    const isBundledOfflineView = Boolean(data?._cacheMeta?.bundledOffline);

    const bottomNavMarkup = `
        <nav class="reader-bottom-nav" aria-label="Chapter navigation">
            ${
                previous
                    ? `
                        <a class="reader-nav-card reader-nav-prev" href="${readHref(previous.bookId, previous.chapter, translation.id)}">
                            <span class="reader-nav-dir">${iconSvg("arrowLeft", { size: 15 })} Previous</span>
                            <strong>${escapeHtml(prevLabel)}</strong>
                        </a>
                    `
                    : '<span></span>'
            }
            ${
                next
                    ? `
                        <a class="reader-nav-card reader-nav-next" href="${readHref(next.bookId, next.chapter, translation.id)}">
                            <span class="reader-nav-dir">Next ${iconSvg("arrowRight", { size: 15 })}</span>
                            <strong>${escapeHtml(nextLabel)}</strong>
                        </a>
                    `
                    : '<span></span>'
            }
        </nav>
    `;

    content.innerHTML = renderBlocks(blocks) + bottomNavMarkup + renderAttribution(translation);
    document.title = `${book.name} ${chapter} (${translationLabel(translation)}) | Sheep's`;

    function updateReaderSubtitle() {
        if (!subtitle) {
            return;
        }
        let suffix = " · read slowly, reflect deeply.";
        if (isDeviceOffline()) {
            suffix = isBundledOfflineView ? " · Available offline" : " · Saved on device";
        } else if (isOfflineCachedView) {
            suffix = " · Saved on device";
        }

        subtitle.textContent = `${verses.length} verses · ${translationName(translation)} (${translationLabel(translation)})${suffix}`;
    }

    updateReaderSubtitle();

    const highlightDialog = document.getElementById("highlight-dialog");
    const highlightForm = document.getElementById("highlight-form");
    const highlightTitle = document.getElementById("highlight-title");
    const highlightColors = document.getElementById("highlight-colors");
    const highlightRemove = document.getElementById("highlight-remove");
    const highlightSave = document.getElementById("highlight-save");
    const highlightError = document.getElementById("highlight-error");

    function key(verse) {
        return verseKey(book.id, chapter, verse);
    }

    function referenceFor(verse) {
        return referenceLabel(booksData.byId, book.id, chapter, verse);
    }

    function verseElement(verse) {
        return content.querySelector(`.verse[data-verse="${verse}"]`);
    }

    function updateMark(verse) {
        const element = verseElement(verse);

        if (!element) {
            return;
        }

        const bookmarked = state.bookmarks.has(key(verse));
        const highlight = state.highlights.get(key(verse));
        const mark = element.querySelector(".verse-mark");

        element.classList.toggle("has-bookmark", bookmarked);
        element.classList.toggle("has-highlight", Boolean(highlight));
        element.dataset.highlight = highlight ? safeHighlightColor(highlight.highlight_color) : "";

        if (mark) {
            mark.hidden = !bookmarked;
        }
    }

    function refreshMarks() {
        for (const verse of verseTexts.keys()) {
            updateMark(verse);
        }
    }

    function updateActionBar() {
        if (state.selected === null) {
            actions.hidden = true;
            return;
        }

        const bookmarked = state.bookmarks.has(key(state.selected));
        const highlighted = state.highlights.has(key(state.selected));

        actionsReference.textContent = referenceFor(state.selected);

        bookmarkButton.innerHTML = bookmarked
            ? `${iconSvg("bookmarkFilled", { size: 15 })}<span>Bookmarked</span>`
            : `${iconSvg("bookmark", { size: 15 })}<span>Bookmark</span>`;
        bookmarkButton.classList.toggle("is-active-action", bookmarked);
        bookmarkButton.setAttribute("aria-pressed", String(bookmarked));

        highlightButton.innerHTML = highlighted
            ? `${iconSvg("highlighter", { size: 15 })}<span>Highlighted</span>`
            : `${iconSvg("highlighter", { size: 15 })}<span>Highlight</span>`;
        highlightButton.classList.toggle("is-active-action", highlighted);
        highlightButton.setAttribute("aria-pressed", String(highlighted));

        actions.hidden = false;
    }

    function closeActions() {
        if (state.selected !== null) {
            verseElement(state.selected)?.classList.remove("is-selected");
        }

        state.selected = null;
        actions.hidden = true;
    }

    function selectVerse(verse) {
        const element = verseElement(verse);

        if (!element) {
            return;
        }

        if (state.selected !== null && state.selected !== verse) {
            verseElement(state.selected)?.classList.remove("is-selected");
        }

        state.selected = verse;
        element.classList.add("is-selected");
        updateActionBar();
    }

    function updateColorSelection() {
        for (const button of highlightColors.querySelectorAll("[data-color]")) {
            const selected = button.dataset.color === state.highlightChoice;
            button.classList.toggle("is-selected", selected);
            button.setAttribute("aria-checked", String(selected));
        }
    }

    function openHighlightDialog() {
        if (state.selected === null) {
            return;
        }

        const existing = state.highlights.get(key(state.selected));

        state.highlightTarget = state.selected;
        state.highlightChoice = safeHighlightColor(existing?.highlight_color || HIGHLIGHT_COLORS[0]);

        highlightTitle.textContent = referenceFor(state.highlightTarget);
        highlightRemove.hidden = !existing;
        setFormError(
            highlightError,
            canUseApi()
                ? ""
                : "You're offline. Reconnect to save highlight changes to your library.",
        );
        highlightSave.disabled = !canUseApi();
        highlightRemove.disabled = !canUseApi();
        updateColorSelection();
        openDialog(highlightDialog);
    }

    async function toggleBookmark() {
        if (state.selected === null) {
            return;
        }

        if (!canUseApi()) {
            toast(
                isDeviceOffline()
                    ? "Internet not available"
                    : "Unable to reach the server to update bookmarks.",
                isDeviceOffline() ? "offline" : "info",
                { duration: 3000 },
            );
            return;
        }

        const verse = state.selected;
        const markKey = key(verse);
        const existing = state.bookmarks.get(markKey);

        setBusy(bookmarkButton, true, "Saving…");

        try {
            if (existing) {
                await api.del(`/api/bookmarks/${existing.id}`);
                state.bookmarks.delete(markKey);
                updateCachedLibraryItem("bookmarks", (items) =>
                    items.filter((item) => Number(item.id) !== Number(existing.id)),
                );
                toast("Bookmark removed.");
            } else {
                const response = await api.post("/api/bookmarks/", {
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                });

                const record = {
                    id: response.bookmark_id,
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                    created_at: new Date().toISOString(),
                };

                state.bookmarks.set(markKey, record);
                updateCachedLibraryItem("bookmarks", (items) => [
                    record,
                    ...items.filter((item) => Number(item.id) !== Number(record.id)),
                ]);

                toast("Verse bookmarked.", "success");
            }

            updateMark(verse);
            updateActionBar();
        } catch (error) {
            toast(
                error.message || "Unable to update this bookmark right now.",
                "info",
            );
        } finally {
            setBusy(bookmarkButton, false);
            updateActionBar();
        }
    }

    async function saveHighlight() {
        if (state.highlightTarget === null) {
            return;
        }

        if (!canUseApi()) {
            setFormError(
                highlightError,
                "You're offline. Highlight changes aren't saved until you reconnect.",
            );
            return;
        }

        const verse = state.highlightTarget;
        const markKey = key(verse);
        const existing = state.highlights.get(markKey);
        const color = state.highlightChoice;

        setFormError(highlightError, "");
        setBusy(highlightSave, true, "Saving…");

        try {
            let removed = false;

            if (existing && existing.highlight_color !== color) {
                await api.del(`/api/highlights/${existing.id}`);
                state.highlights.delete(markKey);
                updateCachedLibraryItem("highlights", (items) =>
                    items.filter((item) => Number(item.id) !== Number(existing.id)),
                );
                removed = true;
                updateMark(verse);
            }

            if (!existing || removed) {
                const response = await api.post("/api/highlights/", {
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                    highlight_color: color,
                });

                const record = {
                    id: response.highlight_id,
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                    highlight_color: color,
                    created_at: new Date().toISOString(),
                };

                state.highlights.set(markKey, record);
                updateCachedLibraryItem("highlights", (items) => [
                    record,
                    ...items.filter((item) => Number(item.id) !== Number(record.id)),
                ]);
            }

            updateMark(verse);
            updateActionBar();
            closeDialog(highlightDialog);
            toast("Highlight saved.", "success");
        } catch (error) {
            setFormError(highlightError, error.message || "Unable to save this highlight.");
            refreshMarks();
        } finally {
            setBusy(highlightSave, false);
        }
    }

    async function removeHighlight() {
        if (state.highlightTarget === null) {
            return;
        }

        if (!canUseApi()) {
            setFormError(
                highlightError,
                "You're offline. Reconnect to remove this highlight.",
            );
            return;
        }

        const verse = state.highlightTarget;
        const markKey = key(verse);
        const existing = state.highlights.get(markKey);

        if (!existing) {
            closeDialog(highlightDialog);
            return;
        }

        setBusy(highlightRemove, true, "Removing…");

        try {
            await api.del(`/api/highlights/${existing.id}`);
            state.highlights.delete(markKey);
            updateCachedLibraryItem("highlights", (items) =>
                items.filter((item) => Number(item.id) !== Number(existing.id)),
            );
            updateMark(verse);
            updateActionBar();
            closeDialog(highlightDialog);
            toast("Highlight removed.");
        } catch (error) {
            setFormError(highlightError, error.message || "Unable to remove this highlight.");
        } finally {
            setBusy(highlightRemove, false);
        }
    }

    content.addEventListener("click", (event) => {
        if (event.target.closest("a")) {
            return;
        }

        const verseElementNode = event.target.closest(".verse");

        if (!verseElementNode) {
            return;
        }

        const selection = window.getSelection();

        if (
            selection
            && selection.toString().trim()
            && !event.target.closest(".verse-action")
        ) {
            return;
        }

        selectVerse(Number(verseElementNode.dataset.verse));
    });

    bookmarkButton.onclick = toggleBookmark;
    highlightButton.onclick = openHighlightDialog;

    noteButton.onclick = () => {
        if (state.selected === null) {
            return;
        }

        openNoteDialog({
            defaults: {
                title: referenceFor(state.selected),
                bookId: book.id,
                chapter,
                verse: state.selected,
                translationId: translation.id,
            },
        });
    };

    aiButton.onclick = () => {
        if (state.selected === null) {
            return;
        }

        const verse = state.selected;
        const draft = aiDraftForPassage(
            booksData.byId,
            book.id,
            chapter,
            verse,
            verseTexts.get(verse),
        );

        ctx.navigate(`#/ai?draft=${encodeURIComponent(draft)}`);
    };

    closeButton.onclick = closeActions;

    highlightColors.onclick = (event) => {
        const button = event.target.closest("[data-color]");

        if (!button) {
            return;
        }

        state.highlightChoice = safeHighlightColor(button.dataset.color);
        updateColorSelection();
    };

    highlightForm.onsubmit = (event) => {
        event.preventDefault();
        saveHighlight();
    };

    highlightRemove.onclick = removeHighlight;

    const onKeydown = (event) => {
        if (event.key === "Escape") {
            if (!actions.hidden) {
                closeActions();
            }

            if (!bookPanel.hidden) {
                setBookPanelOpen(false);
                bookToggle.focus();
            }

            if (!chapterPanel.hidden) {
                setChapterPanelOpen(false);
                chapterToggle.focus();
            }

            if (!translationPanel.hidden) {
                setTranslationPanelOpen(false);
                translationToggle.focus();
            }
        }
    };

    document.addEventListener("keydown", onKeydown);

    refreshMarks();

    const recordKey = `${translation.id}.${book.id}.${chapter}`;

    function recordReadingIfConnected() {
        if (!canUseApi() || recordedChapters.has(recordKey)) {
            return;
        }

        recordedChapters.add(recordKey);
        api.post("/api/reading-history/", {
            translation_code: translation.id,
            book_id: book.id,
            chapter_number: chapter,
        }).then((res) => {
            const entry = {
                id: res?.history_id || Date.now(),
                translation_code: translation.id,
                book_id: book.id,
                chapter_number: chapter,
                last_verse_number: null,
                last_read_at: new Date().toISOString(),
            };
            updateCachedLibraryItem("reading_history", (items) => [
                entry,
                ...items.filter((item) => !(
                    item.book_id === book.id
                    && Number(item.chapter_number) === chapter
                    && (item.translation_code || DEFAULT_TRANSLATION) === translation.id
                )),
            ]);
        }).catch(() => {
            recordedChapters.delete(recordKey);
        });
    }

    recordReadingIfConnected();

    const unsubscribe = subscribeConnectivity(async (info) => {
        if (!ctx.isCurrent()) {
            return;
        }

        updateReaderSubtitle();

        if (!bookPanel.hidden) {
            renderBookOptions();
        }
        if (!chapterPanel.hidden) {
            renderChapterOptions();
        }
        if (!translationPanel.hidden) {
            renderTranslationOptions();
        }

        if (highlightDialog?.open) {
            highlightSave.disabled = !info.canUseApi;
            highlightRemove.disabled = !info.canUseApi;
            if (info.canUseApi) {
                setFormError(highlightError, "");
            }
        }

        if (info.status === "online" && translationsData.translations.length <= 1) {
            getTranslations({ force: true })
                .then((fresh) => {
                    if (!ctx.isCurrent() || !fresh?.translations?.length) {
                        return;
                    }
                    translationsData = fresh;
                    const refreshedLanguages = [...new Map(
                        translationsData.translations.map((item) => [
                            item.language || "",
                            item.languageEnglishName || item.languageName || item.language || "Unknown",
                        ]),
                    )].sort((a, b) => a[1].localeCompare(b[1]));
                    translationLanguage.innerHTML = '<option value="">All languages</option>'
                        + refreshedLanguages.map(([code, label]) => (
                            `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`
                        )).join("");
                    if (!translationPanel.hidden) {
                        renderTranslationOptions();
                    }
                })
                .catch(() => {});
        }

        if (info.canUseApi) {
            recordReadingIfConnected();
            try {
                const freshMarks = await loadChapterMarks(book.id, chapter, translation.id);
                if (!ctx.isCurrent()) {
                    return;
                }
                state.bookmarks = freshMarks.bookmarks;
                state.highlights = freshMarks.highlights;
                refreshMarks();
                updateActionBar();
            } catch (error) {
                /* Keep existing marks on screen. */
            }
        }
    });

    return () => {
        unsubscribe();
        document.removeEventListener("keydown", onKeydown);
        document.removeEventListener("click", onDocumentClick);
        highlightForm.onsubmit = null;
        highlightColors.onclick = null;
        highlightRemove.onclick = null;
        closeDialog(highlightDialog);
    };
}
