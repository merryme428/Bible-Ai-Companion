import { api, savePreferences } from "../api.js";
import {
    adjacentChapter,
    aiDraftForPassage,
    bookOptions,
    chapterBlocks,
    chapterOptions,
    DEFAULT_TRANSLATION,
    getBooks,
    getChapter,
    getSelectedTranslation,
    getTranslations,
    referenceLabel,
    setSelectedTranslation,
    translationLabel,
    translationName,
    verseKey,
} from "../data.js";
import { openNoteDialog } from "../note-dialog.js";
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
    const [bookmarks, highlights] = await Promise.allSettled([
        api.get("/api/bookmarks/?limit=500"),
        api.get("/api/highlights/?limit=500"),
    ]);

    return {
        bookmarks: chapterMarkMap(
            bookmarks.status === "fulfilled" ? bookmarks.value.bookmarks : [],
            bookId,
            chapter,
            translationId,
        ),
        highlights: chapterMarkMap(
            highlights.status === "fulfilled" ? highlights.value.highlights : [],
            bookId,
            chapter,
            translationId,
        ),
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
                        <span class="verse-mark" aria-hidden="true" hidden>♥</span>
                        <button
                            class="verse-action"
                            type="button"
                            data-verse="${block.number}"
                            aria-label="Open actions for verse ${block.number}"
                        >⋯</button>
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

export default async function renderReader(root, ctx, route) {
    const requestedBook = String(route.segments[1] || "JHN").toUpperCase();
    const requestedChapter = Number.parseInt(route.segments[2] || "3", 10) || 1;

    let translationsData;

    try {
        translationsData = await getTranslations();
    } catch (error) {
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

    if (ctx.sessionReady) {
        savePreferences({ default_translation: translation.id }).catch(() => {
            /* The local selection still works for this visit. */
        });
    }

    let booksData;

    try {
        booksData = await getBooks(translation.id);
    } catch (error) {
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

    root.innerHTML = `
        <header class="view-head">
            <div>
                <span class="eyebrow">SCRIPTURE · ${escapeHtml(translationLabel(translation))}</span>
                <h1><span class="accent">${escapeHtml(book.name)}</span> ${chapter}</h1>
                <p class="view-sub" id="reader-subtitle">Opening the chapter…</p>
            </div>

            <div class="view-actions">
                <a class="button button-ghost" href="#/ai?draft=${encodeURIComponent(
                    `Help me understand ${book.name} ${chapter} as a whole.`,
                )}">
                    ✧ Ask AI about this chapter
                </a>
            </div>
        </header>

        <div class="reader-toolbar">
            <div class="reader-selects">
                <div class="select-field book-field">
                    <label for="reader-book" id="book-field-label">Book</label>
                    <select id="reader-book" class="native-select-desktop">${bookOptions(books, book.id)}</select>
                    <button
                        type="button"
                        class="picker-toggle mobile-picker-toggle"
                        id="book-toggle"
                        aria-haspopup="listbox"
                        aria-expanded="false"
                        aria-labelledby="book-field-label book-toggle"
                    >
                        <span class="picker-toggle-label">${escapeHtml(book.name)}</span>
                        <span class="translation-toggle-caret" aria-hidden="true">▾</span>
                    </button>

                    <div class="picker-panel book-panel" id="book-panel" hidden>
                        <label class="translation-search-field">
                            <span class="visually-hidden">Search Bible books</span>
                            <input
                                type="search"
                                id="book-search"
                                placeholder="Search books…"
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
                    <label for="reader-chapter" id="chapter-field-label">Chapter</label>
                    <select id="reader-chapter" class="native-select-desktop">${chapterOptions(book, chapter)}</select>
                    <button
                        type="button"
                        class="picker-toggle mobile-picker-toggle"
                        id="chapter-toggle"
                        aria-haspopup="listbox"
                        aria-expanded="false"
                        aria-labelledby="chapter-field-label chapter-toggle"
                    >
                        <span class="picker-toggle-label">${chapter}</span>
                        <span class="translation-toggle-caret" aria-hidden="true">▾</span>
                    </button>

                    <div class="picker-panel chapter-panel" id="chapter-panel" hidden>
                        <div class="picker-panel-head">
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
                        <span class="translation-toggle-caret" aria-hidden="true">▾</span>
                    </button>

                    <div class="translation-panel" id="translation-panel" hidden>
                        <label class="translation-search-field">
                            <span class="visually-hidden">Search translations</span>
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
                <button
                    type="button"
                    class="icon-button"
                    id="reader-prev"
                    aria-label="Previous chapter"
                    title="Previous chapter"
                    ${previous ? "" : "disabled"}
                >←</button>
                <button
                    type="button"
                    class="icon-button"
                    id="reader-next"
                    aria-label="Next chapter"
                    title="Next chapter"
                    ${next ? "" : "disabled"}
                >→</button>
            </div>
        </div>

        <p class="reader-hint">
            Select any verse to bookmark it, highlight it, write a note, or ask Sheep's about it.
        </p>

        <section class="reader-card" id="reader-content" aria-live="polite">
            <div class="view-loading" role="status">
                <span class="spinner" aria-hidden="true"></span>
                <span>Loading ${escapeHtml(book.name)} ${chapter}…</span>
            </div>
        </section>

        <div class="verse-actions" id="verse-actions" hidden>
            <div class="verse-actions-ref">
                <span class="eyebrow">SELECTED VERSE</span>
                <strong id="verse-actions-ref"></strong>
            </div>

            <div class="verse-actions-buttons">
                <button type="button" class="button button-ghost" id="verse-bookmark">♡ Bookmark</button>
                <button type="button" class="button button-ghost" id="verse-highlight">✎ Highlight</button>
                <button type="button" class="button button-ghost" id="verse-note">▧ Note</button>
                <button type="button" class="button button-ghost" id="verse-ai">✧ Ask AI</button>
                <button
                    type="button"
                    class="icon-button"
                    id="verse-close"
                    aria-label="Close verse actions"
                >✕</button>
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
    const chapterOptionsGrid = document.getElementById("chapter-options");
    const prevButton = document.getElementById("reader-prev");
    const nextButton = document.getElementById("reader-next");

    const translationToggle = document.getElementById("translation-toggle");
    const translationPanel = document.getElementById("translation-panel");
    const translationSearch = document.getElementById("translation-search");
    const translationLanguage = document.getElementById("translation-language");
    const translationOptions = document.getElementById("translation-options");

    const translationFilter = {
        search: "",
        language: "",
    };

    let bookQuery = "";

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
    }

    function renderBookOptions() {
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

                return `
                    <button
                        type="button"
                        class="translation-option book-option${selected ? " is-selected" : ""}"
                        role="option"
                        aria-selected="${selected ? "true" : "false"}"
                        data-book-id="${escapeHtml(item.id)}"
                    >
                        <span class="book-option-name">${escapeHtml(item.name)}</span>
                        <span class="book-option-meta">${chaptersCount} ch</span>
                    </button>
                `;
            })
            .join("");
    }

    function renderChapterOptions() {
        const items = [];

        for (let num = 1; num <= totalChapters; num += 1) {
            const selected = num === chapter;
            items.push(`
                <button
                    type="button"
                    class="chapter-option${selected ? " is-selected" : ""}"
                    role="option"
                    aria-selected="${selected ? "true" : "false"}"
                    data-chapter-num="${num}"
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
        const matches = translationsData.translations.filter(translationMatches);

        if (!matches.length) {
            translationOptions.innerHTML = '<p class="translation-empty">No translations match your search.</p>';
            return;
        }

        translationOptions.innerHTML = matches
            .map((item) => {
                const selected = item.id === translation.id;
                const nativeName = item.name && item.name !== item.englishName
                    ? ` · ${item.name}`
                    : "";
                const language = item.languageEnglishName || item.languageName || item.language || "";

                return `
                    <button
                        type="button"
                        class="translation-option${selected ? " is-selected" : ""}"
                        role="option"
                        aria-selected="${selected ? "true" : "false"}"
                        data-translation="${escapeHtml(item.id)}"
                    >
                        <span class="translation-option-abbr">${escapeHtml(translationLabel(item))}</span>
                        <span class="translation-option-info">
                            <strong>${escapeHtml(translationName(item))}</strong>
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

        if (ctx.sessionReady) {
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
    const marksPromise = ctx.sessionReady
        ? loadChapterMarks(book.id, chapter, translation.id)
        : Promise.resolve({ bookmarks: new Map(), highlights: new Map() });

    try {
        data = await getChapter(book.id, chapter, translation.id, { signal: ctx.signal });
    } catch (error) {
        if (ctx.signal.aborted || !ctx.isCurrent()) {
            return;
        }

        if (subtitle) {
            subtitle.textContent = "The chapter could not be loaded.";
        }

        content.innerHTML = errorView(
            error.message || "Unable to load this chapter.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );

        content.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    const marks = await marksPromise;

    if (!ctx.isCurrent()) {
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

    content.innerHTML = renderBlocks(blocks) + renderAttribution(translation);
    document.title = `${book.name} ${chapter} (${translationLabel(translation)}) | Sheep's`;

    if (subtitle) {
        subtitle.textContent = `${verses.length} verses · ${translationName(translation)} (${translationLabel(translation)}) · read slowly, reflect deeply.`;
    }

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

        bookmarkButton.textContent = bookmarked ? "♥ Bookmarked" : "♡ Bookmark";
        bookmarkButton.setAttribute("aria-pressed", String(bookmarked));

        highlightButton.textContent = highlighted ? "✎ Highlighted" : "✎ Highlight";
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
        setFormError(highlightError, "");
        updateColorSelection();
        openDialog(highlightDialog);
    }

    async function toggleBookmark() {
        if (state.selected === null) {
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
                toast("Bookmark removed.");
            } else {
                const response = await api.post("/api/bookmarks/", {
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                });

                state.bookmarks.set(markKey, {
                    id: response.bookmark_id,
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                });

                toast("Verse bookmarked.", "success");
            }

            updateMark(verse);
            updateActionBar();
        } catch (error) {
            toast(error.message || "Unable to update this bookmark.", "warning");
        } finally {
            setBusy(bookmarkButton, false);
            updateActionBar();
        }
    }

    async function saveHighlight() {
        if (state.highlightTarget === null) {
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

                state.highlights.set(markKey, {
                    id: response.highlight_id,
                    translation_code: translation.id,
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                    highlight_color: color,
                });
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

    if (ctx.sessionReady) {
        const recordKey = `${translation.id}.${book.id}.${chapter}`;

        if (!recordedChapters.has(recordKey)) {
            recordedChapters.add(recordKey);

            api.post("/api/reading-history/", {
                translation_code: translation.id,
                book_id: book.id,
                chapter_number: chapter,
            }).catch(() => {
                recordedChapters.delete(recordKey);
            });
        }
    }

    return () => {
        document.removeEventListener("keydown", onKeydown);
        document.removeEventListener("click", onDocumentClick);
        highlightForm.onsubmit = null;
        highlightColors.onclick = null;
        highlightRemove.onclick = null;
        closeDialog(highlightDialog);
    };
}
