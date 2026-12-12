import { api } from "../api.js";
import {
    adjacentChapter,
    aiDraftForPassage,
    bookOptions,
    chapterBlocks,
    chapterOptions,
    getBooks,
    getChapter,
    referenceLabel,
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

function chapterMarkMap(records, bookId, chapter) {
    const map = new Map();

    for (const record of records || []) {
        if (
            String(record.book_id) === bookId
            && Number(record.chapter_number) === Number(chapter)
        ) {
            map.set(
                verseKey(bookId, chapter, record.verse_number),
                record,
            );
        }
    }

    return map;
}

async function loadChapterMarks(bookId, chapter) {
    const [bookmarks, highlights] = await Promise.allSettled([
        api.get("/api/bookmarks/?limit=500"),
        api.get("/api/highlights/?limit=500"),
    ]);

    return {
        bookmarks: chapterMarkMap(
            bookmarks.status === "fulfilled" ? bookmarks.value.bookmarks : [],
            bookId,
            chapter,
        ),
        highlights: chapterMarkMap(
            highlights.status === "fulfilled" ? highlights.value.highlights : [],
            bookId,
            chapter,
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

    let booksData;

    try {
        booksData = await getBooks();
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
            '<a class="button button-primary" href="#/read/JHN/3">Open John 3</a>',
        );
        return;
    }

    const totalChapters = Math.max(1, Number(book.numberOfChapters) || 1);
    const chapter = Math.min(Math.max(1, requestedChapter), totalChapters);

    if (chapter !== requestedChapter) {
        ctx.navigate(`#/read/${book.id}/${chapter}`);
        return;
    }

    const previous = adjacentChapter(books, book.id, chapter, -1);
    const next = adjacentChapter(books, book.id, chapter, 1);

    root.innerHTML = `
        <header class="view-head">
            <div>
                <span class="eyebrow">SCRIPTURE · KJV</span>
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
                <label class="select-field">
                    <span>Book</span>
                    <select id="reader-book">${bookOptions(books, book.id)}</select>
                </label>

                <label class="select-field">
                    <span>Chapter</span>
                    <select id="reader-chapter">${chapterOptions(book, chapter)}</select>
                </label>
            </div>

            <div class="reader-pager">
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
    const prevButton = document.getElementById("reader-prev");
    const nextButton = document.getElementById("reader-next");

    bookSelect.onchange = () => {
        ctx.navigate(`#/read/${bookSelect.value}/1`);
    };

    chapterSelect.onchange = () => {
        ctx.navigate(`#/read/${book.id}/${chapterSelect.value}`);
    };

    prevButton.onclick = () => {
        if (previous) {
            ctx.navigate(`#/read/${previous.bookId}/${previous.chapter}`);
        }
    };

    nextButton.onclick = () => {
        if (next) {
            ctx.navigate(`#/read/${next.bookId}/${next.chapter}`);
        }
    };

    let data;
    const marksPromise = ctx.sessionReady
        ? loadChapterMarks(book.id, chapter)
        : Promise.resolve({ bookmarks: new Map(), highlights: new Map() });

    try {
        data = await getChapter(book.id, chapter, { signal: ctx.signal });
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

    content.innerHTML = renderBlocks(blocks);
    document.title = `${book.name} ${chapter} | Sheep's`;

    if (subtitle) {
        subtitle.textContent = `${verses.length} verses · King James Version · read slowly, reflect deeply.`;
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
                    translation_code: "eng_kjv",
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                });

                state.bookmarks.set(markKey, {
                    id: response.bookmark_id,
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
                    translation_code: "eng_kjv",
                    book_id: book.id,
                    chapter_number: chapter,
                    verse_number: verse,
                    highlight_color: color,
                });

                state.highlights.set(markKey, {
                    id: response.highlight_id,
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
        if (event.key === "Escape" && !actions.hidden) {
            closeActions();
        }
    };

    document.addEventListener("keydown", onKeydown);

    refreshMarks();

    if (ctx.sessionReady) {
        const recordKey = `${book.id}.${chapter}`;

        if (!recordedChapters.has(recordKey)) {
            recordedChapters.add(recordKey);

            api.post("/api/reading-history/", {
                translation_code: "eng_kjv",
                book_id: book.id,
                chapter_number: chapter,
            }).catch(() => {
                recordedChapters.delete(recordKey);
            });
        }
    }

    return () => {
        document.removeEventListener("keydown", onKeydown);
        highlightForm.onsubmit = null;
        highlightColors.onclick = null;
        highlightRemove.onclick = null;
        closeDialog(highlightDialog);
    };
}
