import { api } from "../api.js";
import {
    DEFAULT_TRANSLATION,
    findVerse,
    getBooks,
    getChapter,
    referenceLabel,
} from "../data.js";
import { openNoteDialog } from "../note-dialog.js";
import {
    confirmDialog,
    emptyState,
    escapeHtml,
    errorView,
    formatRelative,
    safeHighlightColor,
    toast,
} from "../ui.js";

function head({ eyebrow, title, description, action = "" }) {
    return `
        <header class="view-head">
            <div>
                <span class="eyebrow">${escapeHtml(eyebrow)}</span>
                <h1>${escapeHtml(title)}</h1>
                <p class="view-sub">${escapeHtml(description)}</p>
            </div>
            ${action ? `<div class="view-actions">${action}</div>` : ""}
        </header>
    `;
}

function readerHref(record) {
    const translation = record.translation_code || DEFAULT_TRANSLATION;

    return `#/read/${encodeURIComponent(record.book_id)}/${Number(record.chapter_number)}?translation=${encodeURIComponent(translation)}`;
}

function booksFrom(result) {
    return result.status === "fulfilled" ? result.value : { books: [], byId: {} };
}

async function fillPreviews(container, records, ctx) {
    const groups = new Map();

    for (const record of records) {
        const translation = record.translation_code || DEFAULT_TRANSLATION;
        const key = `${translation}.${record.book_id}.${record.chapter_number}`;

        if (!groups.has(key)) {
            groups.set(key, []);
        }

        groups.get(key).push(record);
    }

    const keys = [...groups.keys()].slice(0, 12);

    const results = await Promise.allSettled(
        keys.map(async (key) => {
            const [translation, bookId, chapter] = key.split(".");
            const data = await getChapter(bookId, Number(chapter), translation);
            return { key, data };
        }),
    );

    if (!ctx.isCurrent()) {
        return;
    }

    const chapters = new Map();

    for (const result of results) {
        if (result.status === "fulfilled") {
            chapters.set(result.value.key, result.value.data);
        }
    }

    for (const record of records) {
        const element = container.querySelector(
            `[data-preview-id="${Number(record.id)}"]`,
        );

        if (!element) {
            continue;
        }

        const recordTranslation = record.translation_code || DEFAULT_TRANSLATION;
        const data = chapters.get(`${recordTranslation}.${record.book_id}.${record.chapter_number}`);
        const verse = data ? findVerse(data, record.verse_number) : null;

        element.classList.remove("is-loading");
        element.textContent = verse
            ? `“${verse.text}”`
            : "Open the passage to read this verse.";
    }
}

function previewMarkup(record) {
    return `
        <p class="library-preview is-loading" data-preview-id="${Number(record.id)}">
            Loading verse…
        </p>
    `;
}

/* -------------------------------------------------------------------------
 * Bookmarks
 * ---------------------------------------------------------------------- */

export async function renderBookmarks(root, ctx) {
    if (!ctx.sessionReady) {
        root.innerHTML = errorView("Bookmarks need a connection to the API.");
        return;
    }

    const [booksResult, listResult] = await Promise.allSettled([
        getBooks(),
        api.get("/api/bookmarks/?limit=500"),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (listResult.status === "rejected") {
        root.innerHTML = errorView(
            listResult.reason?.message || "Unable to load bookmarks.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    const books = booksFrom(booksResult);
    const records = listResult.value?.bookmarks || [];
    const count = listResult.value?.total ?? records.length;

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "Bookmarks",
            description: `${count} saved verse${count === 1 ? "" : "s"} · kept in this guest session.`,
            action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
        })}

        <section class="library-list" aria-label="Bookmarked verses">
            ${
                records.length
                    ? records
                        .map((record) => {
                            const reference = referenceLabel(
                                books.byId,
                                record.book_id,
                                record.chapter_number,
                                record.verse_number,
                            );

                            return `
                                <article class="library-item" data-record="${Number(record.id)}">
                                    <div class="library-icon" aria-hidden="true">♡</div>

                                    <div class="library-main">
                                        <div class="library-title-row">
                                            <a class="library-reference" href="${readerHref(record)}">${escapeHtml(reference)}</a>
                                            <span class="library-meta">Saved ${escapeHtml(formatRelative(record.created_at))}</span>
                                        </div>
                                        ${previewMarkup(record)}
                                    </div>

                                    <div class="library-actions">
                                        <a class="button button-ghost button-small" href="${readerHref(record)}">Open</a>
                                        <button
                                            class="icon-button"
                                            type="button"
                                            data-delete="${Number(record.id)}"
                                            aria-label="Delete bookmark"
                                            title="Delete bookmark"
                                        >✕</button>
                                    </div>
                                </article>
                            `;
                        })
                        .join("")
                    : emptyState({
                        icon: "♡",
                        title: "No bookmarks yet",
                        message: "Open a chapter, select a verse, and tap Bookmark to keep it here.",
                        action: '<a class="button button-primary" href="#/read/JHN/3">Open the reader</a>',
                    })
            }
        </section>
    `;

    const list = root.querySelector(".library-list");

    list.onclick = async (event) => {
        const button = event.target.closest("[data-delete]");

        if (!button) {
            return;
        }

        const record = records.find((item) => Number(item.id) === Number(button.dataset.delete));
        const reference = record
            ? referenceLabel(books.byId, record.book_id, record.chapter_number, record.verse_number)
            : "this bookmark";

        const confirmed = await confirmDialog({
            title: "Delete this bookmark?",
            message: `${reference} will be removed from your library.`,
            confirmLabel: "Delete",
        });

        if (!confirmed) {
            return;
        }

        try {
            await api.del(`/api/bookmarks/${button.dataset.delete}`);
            toast("Bookmark deleted.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to delete this bookmark.", "warning");
        }
    };

    if (records.length) {
        fillPreviews(list, records, ctx);
    }
}

/* -------------------------------------------------------------------------
 * Highlights
 * ---------------------------------------------------------------------- */

export async function renderHighlights(root, ctx) {
    if (!ctx.sessionReady) {
        root.innerHTML = errorView("Highlights need a connection to the API.");
        return;
    }

    const [booksResult, listResult] = await Promise.allSettled([
        getBooks(),
        api.get("/api/highlights/?limit=500"),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (listResult.status === "rejected") {
        root.innerHTML = errorView(
            listResult.reason?.message || "Unable to load highlights.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    const books = booksFrom(booksResult);
    const records = listResult.value?.highlights || [];
    const count = listResult.value?.total ?? records.length;

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "Highlights",
            description: `${count} highlighted verse${count === 1 ? "" : "s"} · colour-coded for quick recall.`,
            action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
        })}

        <section class="library-list" aria-label="Highlighted verses">
            ${
                records.length
                    ? records
                        .map((record) => {
                            const reference = referenceLabel(
                                books.byId,
                                record.book_id,
                                record.chapter_number,
                                record.verse_number,
                            );
                            const color = safeHighlightColor(record.highlight_color);

                            return `
                                <article class="library-item" data-record="${Number(record.id)}" data-color="${color}">
                                    <div class="library-icon library-icon-swatch" aria-hidden="true">
                                        <span class="color-swatch swatch-${color}"></span>
                                    </div>

                                    <div class="library-main">
                                        <div class="library-title-row">
                                            <a class="library-reference" href="${readerHref(record)}">${escapeHtml(reference)}</a>
                                            <span class="library-meta">${escapeHtml(color)} · ${escapeHtml(formatRelative(record.created_at))}</span>
                                        </div>
                                        ${previewMarkup(record)}
                                    </div>

                                    <div class="library-actions">
                                        <a class="button button-ghost button-small" href="${readerHref(record)}">Open</a>
                                        <button
                                            class="icon-button"
                                            type="button"
                                            data-delete="${Number(record.id)}"
                                            aria-label="Delete highlight"
                                            title="Delete highlight"
                                        >✕</button>
                                    </div>
                                </article>
                            `;
                        })
                        .join("")
                    : emptyState({
                        icon: "✎",
                        title: "No highlights yet",
                        message: "Select a verse in the reader and choose a colour to highlight it.",
                        action: '<a class="button button-primary" href="#/read/JHN/3">Open the reader</a>',
                    })
            }
        </section>
    `;

    const list = root.querySelector(".library-list");

    list.onclick = async (event) => {
        const button = event.target.closest("[data-delete]");

        if (!button) {
            return;
        }

        const record = records.find((item) => Number(item.id) === Number(button.dataset.delete));
        const reference = record
            ? referenceLabel(books.byId, record.book_id, record.chapter_number, record.verse_number)
            : "this highlight";

        const confirmed = await confirmDialog({
            title: "Remove this highlight?",
            message: `${reference} will no longer be highlighted.`,
            confirmLabel: "Remove",
        });

        if (!confirmed) {
            return;
        }

        try {
            await api.del(`/api/highlights/${button.dataset.delete}`);
            toast("Highlight removed.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to remove this highlight.", "warning");
        }
    };

    if (records.length) {
        fillPreviews(list, records, ctx);
    }
}

/* -------------------------------------------------------------------------
 * Notes
 * ---------------------------------------------------------------------- */

export async function renderNotes(root, ctx) {
    if (!ctx.sessionReady) {
        root.innerHTML = errorView("Notes need a connection to the API.");
        return;
    }

    const [booksResult, listResult] = await Promise.allSettled([
        getBooks(),
        api.get("/api/notes/?limit=200"),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (listResult.status === "rejected") {
        root.innerHTML = errorView(
            listResult.reason?.message || "Unable to load notes.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    const books = booksFrom(booksResult);
    const records = listResult.value?.notes || [];
    const count = listResult.value?.total ?? records.length;

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "My Notes",
            description: `${count} personal note${count === 1 ? "" : "s"} · thoughts to carry with you.`,
            action: '<button class="button button-primary" type="button" data-new-note>+ New note</button>',
        })}

        <section class="notes-grid" aria-label="Personal notes">
            ${
                records.length
                    ? records
                        .map((note) => {
                            const reference = note.book_id
                                ? referenceLabel(
                                    books.byId,
                                    note.book_id,
                                    note.chapter_number,
                                    note.verse_number,
                                )
                                : null;

                            return `
                                <article class="note-card" data-note="${Number(note.id)}">
                                    <div class="note-card-top">
                                        <span class="eyebrow">NOTE</span>
                                        <time>${escapeHtml(formatRelative(note.updated_at))}</time>
                                    </div>

                                    <h3>${escapeHtml(note.title)}</h3>

                                    ${
                                        reference
                                            ? `<a class="reference-chip" href="#/read/${encodeURIComponent(note.book_id)}/${Number(note.chapter_number)}?translation=${encodeURIComponent(note.translation_code || DEFAULT_TRANSLATION)}">${escapeHtml(reference)}</a>`
                                            : ""
                                    }

                                    <p class="note-preview">${escapeHtml(note.content)}</p>

                                    <div class="note-actions">
                                        <button class="text-button" type="button" data-edit="${Number(note.id)}">
                                            Edit
                                        </button>
                                        <button class="text-button text-danger" type="button" data-delete="${Number(note.id)}">
                                            Delete
                                        </button>
                                    </div>
                                </article>
                            `;
                        })
                        .join("")
                    : emptyState({
                        icon: "▧",
                        title: "Your first note is waiting",
                        message: "Capture a thought, a prayer, or something you noticed in Scripture.",
                        action: '<button class="button button-primary" type="button" data-new-note>Write a note</button>',
                    })
            }
        </section>
    `;

    root.onclick = async (event) => {
        if (event.target.closest("[data-new-note]")) {
            openNoteDialog({ onSaved: () => ctx.refresh() });
            return;
        }

        const editButton = event.target.closest("[data-edit]");

        if (editButton) {
            const note = records.find((item) => Number(item.id) === Number(editButton.dataset.edit));

            if (note) {
                openNoteDialog({ note, onSaved: () => ctx.refresh() });
            }

            return;
        }

        const deleteButton = event.target.closest("[data-delete]");

        if (!deleteButton) {
            return;
        }

        const note = records.find((item) => Number(item.id) === Number(deleteButton.dataset.delete));
        const name = note?.title || "this note";

        const confirmed = await confirmDialog({
            title: "Delete this note?",
            message: `“${name}” will be removed from your library. This cannot be undone.`,
            confirmLabel: "Delete",
        });

        if (!confirmed) {
            return;
        }

        try {
            await api.del(`/api/notes/${deleteButton.dataset.delete}`);
            toast("Note deleted.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to delete this note.", "warning");
        }
    };
}

/* -------------------------------------------------------------------------
 * Reading history
 * ---------------------------------------------------------------------- */

export async function renderHistory(root, ctx) {
    if (!ctx.sessionReady) {
        root.innerHTML = errorView("Reading history needs a connection to the API.");
        return;
    }

    const [booksResult, listResult] = await Promise.allSettled([
        getBooks(),
        api.get("/api/reading-history/?limit=200"),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (listResult.status === "rejected") {
        root.innerHTML = errorView(
            listResult.reason?.message || "Unable to load reading history.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return;
    }

    const books = booksFrom(booksResult);
    const records = listResult.value?.reading_history || [];
    const count = listResult.value?.total ?? records.length;

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "Reading History",
            description: `${count} recent chapter${count === 1 ? "" : "s"} · pick up where you left off.`,
            action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
        })}

        <section class="history-list" aria-label="Reading history">
            ${
                records.length
                    ? records
                        .map((record) => {
                            const reference = referenceLabel(
                                books.byId,
                                record.book_id,
                                record.chapter_number,
                            );
                            const lastVerse = record.last_verse_number
                                ? `Stopped at verse ${record.last_verse_number}`
                                : "Chapter opened";

                            return `
                                <article class="history-item" data-record="${Number(record.id)}">
                                    <div class="history-symbol" aria-hidden="true">◷</div>

                                    <div class="history-main">
                                        <a class="library-reference" href="${readerHref(record)}">${escapeHtml(reference)}</a>
                                        <p class="history-meta">
                                            ${escapeHtml(lastVerse)} · ${escapeHtml(formatRelative(record.last_read_at))}
                                        </p>
                                    </div>

                                    <div class="library-actions">
                                        <a class="button button-ghost button-small" href="${readerHref(record)}">Continue</a>
                                        <button
                                            class="icon-button"
                                            type="button"
                                            data-delete="${Number(record.id)}"
                                            aria-label="Delete history entry"
                                            title="Delete history entry"
                                        >✕</button>
                                    </div>
                                </article>
                            `;
                        })
                        .join("")
                    : emptyState({
                        icon: "◷",
                        title: "No reading history yet",
                        message: "Chapters you open will appear here so you can continue easily.",
                        action: '<a class="button button-primary" href="#/read/JHN/3">Start reading</a>',
                    })
            }
        </section>
    `;

    const list = root.querySelector(".history-list");

    list.onclick = async (event) => {
        const button = event.target.closest("[data-delete]");

        if (!button) {
            return;
        }

        const confirmed = await confirmDialog({
            title: "Remove this history entry?",
            message: "The chapter will be removed from your recent reading list.",
            confirmLabel: "Remove",
        });

        if (!confirmed) {
            return;
        }

        try {
            await api.del(`/api/reading-history/${button.dataset.delete}`);
            toast("History entry removed.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to remove this entry.", "warning");
        }
    };
}
