import { api } from "../api.js";
import {
    canUseApi,
    getConnectivity,
    isDeviceOffline,
    subscribeConnectivity,
} from "../connectivity.js";
import {
    DEFAULT_TRANSLATION,
    findVerse,
    getBooks,
    getChapter,
    referenceLabel,
} from "../data.js";
import { openNoteDialog } from "../note-dialog.js";
import { iconSvg } from "../icons.js";
import {
    readCachedLibrary,
    updateCachedLibraryItem,
    writeCachedLibrary,
} from "../storage.js";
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

function offlineLibraryBanner(label) {
    const info = getConnectivity();
    const message = info.isOffline
        ? `Showing saved ${label} from this device. Reconnect to sync changes.`
        : `Showing saved ${label} while reconnecting to Sheep's.`;

    return `
        <div class="offline-inline-note library-offline-note" role="status">
            <span class="offline-inline-dot${info.isOffline ? "" : " is-warm"}" aria-hidden="true"></span>
            <p>${escapeHtml(message)}</p>
        </div>
    `;
}

function offlineLibraryEmptyState({ icon, title, label, action = "" }) {
    const info = getConnectivity();
    const message = info.isOffline
        ? `No ${label} are saved on this device yet. Connect to the internet to load your library.`
        : `Sheep's couldn't load your ${label} right now. This page will update automatically once reconnected.`;

    return emptyState({
        icon,
        title,
        message,
        action: action || (!info.isOffline
            ? '<button class="button button-ghost" type="button" data-retry>Try again</button>'
            : '<a class="button button-ghost" href="#/read/JHN/3">Open Bible Reader</a>'),
    });
}

async function fetchLibraryCollection({ collection, endpoint, field, signal }) {
    const cached = readCachedLibrary(collection);

    if (!canUseApi()) {
        if (cached) {
            return {
                records: cached.items,
                total: cached.total ?? cached.items.length,
                fromCache: true,
            };
        }
        return {
            records: null,
            total: 0,
            fromCache: true,
            unavailable: true,
        };
    }

    try {
        const data = await api.get(endpoint, { signal });
        const records = data?.[field] || [];
        const total = data?.total ?? records.length;
        writeCachedLibrary(collection, records, total);
        return { records, total, fromCache: false };
    } catch (error) {
        if (cached && error?.kind !== "aborted") {
            return {
                records: cached.items,
                total: cached.total ?? cached.items.length,
                fromCache: true,
            };
        }
        throw error;
    }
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
    const offline = isDeviceOffline();

    const results = await Promise.allSettled(
        keys.map(async (key) => {
            const [translation, bookId, chapter] = key.split(".");
            const data = await getChapter(bookId, Number(chapter), translation, {
                cacheOnly: offline,
                signal: ctx.signal,
            });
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
            : (offline
                ? "Connect to the internet to preview this verse."
                : "Open the passage to read this verse.");
    }
}

function previewMarkup(record) {
    return `
        <p class="library-preview is-loading" data-preview-id="${Number(record.id)}">
            Loading verse…
        </p>
    `;
}

function subscribeAutoRefresh(ctx, shouldRefresh) {
    return subscribeConnectivity((info) => {
        if (!ctx.isCurrent()) {
            return;
        }

        if (info.canUseApi && shouldRefresh()) {
            ctx.refresh();
        }
    });
}

/* -------------------------------------------------------------------------
 * Bookmarks
 * ---------------------------------------------------------------------- */

export async function renderBookmarks(root, ctx) {
    let result;
    const [booksResult, dataResult] = await Promise.allSettled([
        getBooks(),
        fetchLibraryCollection({
            collection: "bookmarks",
            endpoint: "/api/bookmarks/?limit=500",
            field: "bookmarks",
            signal: ctx.signal,
        }),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (dataResult.status === "rejected") {
        const err = dataResult.reason;
        const isConnErr = ["offline", "network", "timeout"].includes(err?.kind);
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "Bookmarks",
                description: "Your saved verses.",
                action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
            })}
            ${
                isConnErr
                    ? offlineLibraryEmptyState({
                        icon: "♡",
                        title: "Bookmarks unavailable right now",
                        label: "bookmarks",
                    })
                    : errorView(
                        err?.message || "Unable to load bookmarks.",
                        '<button class="button button-primary" type="button" data-retry>Try again</button>',
                    )
            }
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return subscribeAutoRefresh(ctx, () => true);
    }

    result = dataResult.value;
    const books = booksFrom(booksResult);

    if (result.unavailable) {
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "Bookmarks",
                description: "Saved verses from your guest session.",
                action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
            })}
            ${offlineLibraryEmptyState({
                icon: "♡",
                title: isDeviceOffline() ? "Bookmarks aren't saved offline yet" : "Bookmarks unavailable right now",
                label: "bookmarks",
            })}
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return subscribeAutoRefresh(ctx, () => true);
    }

    const records = result.records || [];
    const count = result.total ?? records.length;
    const offlineMode = result.fromCache || !canUseApi();

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "Bookmarks",
            description: `${count} saved verse${count === 1 ? "" : "s"} · kept in this guest session.`,
            action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
        })}

        ${offlineMode ? offlineLibraryBanner("bookmarks") : ""}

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
                                    <div class="library-icon" aria-hidden="true">${iconSvg("bookmarkFilled", { size: 18 })}</div>

                                    <div class="library-main">
                                        <div class="library-title-row">
                                            <a class="library-reference" href="${readerHref(record)}">${escapeHtml(reference)}</a>
                                            <span class="library-meta">Saved ${escapeHtml(formatRelative(record.created_at))}</span>
                                        </div>
                                        ${previewMarkup(record)}
                                    </div>

                                    <div class="library-actions">
                                        <a class="button button-ghost button-small" href="${readerHref(record)}">
                                            <span>Open</span>
                                            ${iconSvg("arrowRight", { size: 13 })}
                                        </a>
                                        <button
                                            class="icon-button icon-button-danger"
                                            type="button"
                                            data-delete="${Number(record.id)}"
                                            aria-label="Delete bookmark"
                                            title="${offlineMode ? "Reconnect to delete bookmarks" : "Delete bookmark"}"
                                            ${offlineMode ? "disabled" : ""}
                                        >${iconSvg("trash", { size: 15 })}</button>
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

        if (!button || button.disabled) {
            return;
        }

        if (!canUseApi()) {
            toast("Reconnect to remove bookmarks.", "info");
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
            updateCachedLibraryItem("bookmarks", (items) =>
                items.filter((item) => Number(item.id) !== Number(button.dataset.delete)),
            );
            toast("Bookmark deleted.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to delete this bookmark.", "info");
        }
    };

    if (records.length) {
        fillPreviews(list, records, ctx);
    }

    return subscribeAutoRefresh(ctx, () => offlineMode);
}

/* -------------------------------------------------------------------------
 * Highlights
 * ---------------------------------------------------------------------- */

export async function renderHighlights(root, ctx) {
    const [booksResult, dataResult] = await Promise.allSettled([
        getBooks(),
        fetchLibraryCollection({
            collection: "highlights",
            endpoint: "/api/highlights/?limit=500",
            field: "highlights",
            signal: ctx.signal,
        }),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (dataResult.status === "rejected") {
        const err = dataResult.reason;
        const isConnErr = ["offline", "network", "timeout"].includes(err?.kind);
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "Highlights",
                description: "Your highlighted verses.",
                action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
            })}
            ${
                isConnErr
                    ? offlineLibraryEmptyState({
                        icon: "✎",
                        title: "Highlights unavailable right now",
                        label: "highlights",
                    })
                    : errorView(
                        err?.message || "Unable to load highlights.",
                        '<button class="button button-primary" type="button" data-retry>Try again</button>',
                    )
            }
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return subscribeAutoRefresh(ctx, () => true);
    }

    const result = dataResult.value;
    const books = booksFrom(booksResult);

    if (result.unavailable) {
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "Highlights",
                description: "Colour-coded verses for quick recall.",
                action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
            })}
            ${offlineLibraryEmptyState({
                icon: "✎",
                title: isDeviceOffline() ? "Highlights aren't saved offline yet" : "Highlights unavailable right now",
                label: "highlights",
            })}
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return subscribeAutoRefresh(ctx, () => true);
    }

    const records = result.records || [];
    const count = result.total ?? records.length;
    const offlineMode = result.fromCache || !canUseApi();

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "Highlights",
            description: `${count} highlighted verse${count === 1 ? "" : "s"} · colour-coded for quick recall.`,
            action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
        })}

        ${offlineMode ? offlineLibraryBanner("highlights") : ""}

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
                                <article class="library-item library-highlight-item" data-record="${Number(record.id)}" data-color="${color}">
                                    <div class="library-icon library-icon-swatch" aria-hidden="true">
                                        <span class="color-swatch swatch-${color}"></span>
                                    </div>

                                    <div class="library-main">
                                        <div class="library-title-row">
                                            <a class="library-reference" href="${readerHref(record)}">${escapeHtml(reference)}</a>
                                            <span class="highlight-color-badge badge-${color}">${escapeHtml(color)}</span>
                                            <span class="library-meta">${escapeHtml(formatRelative(record.created_at))}</span>
                                        </div>
                                        ${previewMarkup(record)}
                                    </div>

                                    <div class="library-actions">
                                        <a class="button button-ghost button-small" href="${readerHref(record)}">
                                            <span>Open</span>
                                            ${iconSvg("arrowRight", { size: 13 })}
                                        </a>
                                        <button
                                            class="icon-button icon-button-danger"
                                            type="button"
                                            data-delete="${Number(record.id)}"
                                            aria-label="Delete highlight"
                                            title="${offlineMode ? "Reconnect to remove highlights" : "Delete highlight"}"
                                            ${offlineMode ? "disabled" : ""}
                                        >${iconSvg("trash", { size: 15 })}</button>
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

        if (!button || button.disabled) {
            return;
        }

        if (!canUseApi()) {
            toast("Reconnect to remove highlights.", "info");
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
            updateCachedLibraryItem("highlights", (items) =>
                items.filter((item) => Number(item.id) !== Number(button.dataset.delete)),
            );
            toast("Highlight removed.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to remove this highlight.", "info");
        }
    };

    if (records.length) {
        fillPreviews(list, records, ctx);
    }

    return subscribeAutoRefresh(ctx, () => offlineMode);
}

/* -------------------------------------------------------------------------
 * Notes
 * ---------------------------------------------------------------------- */

export async function renderNotes(root, ctx) {
    const [booksResult, dataResult] = await Promise.allSettled([
        getBooks(),
        fetchLibraryCollection({
            collection: "notes",
            endpoint: "/api/notes/?limit=200",
            field: "notes",
            signal: ctx.signal,
        }),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (dataResult.status === "rejected") {
        const err = dataResult.reason;
        const isConnErr = ["offline", "network", "timeout"].includes(err?.kind);
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "My Notes",
                description: "Thoughts to carry with you.",
                action: '<button class="button button-primary" type="button" data-new-note>+ New note</button>',
            })}
            ${
                isConnErr
                    ? offlineLibraryEmptyState({
                        icon: "▧",
                        title: "Notes unavailable right now",
                        label: "notes",
                        action: '<button class="button button-ghost" type="button" data-new-note>Draft a note</button>',
                    })
                    : errorView(
                        err?.message || "Unable to load notes.",
                        '<button class="button button-primary" type="button" data-retry>Try again</button>',
                    )
            }
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        root.onclick = (event) => {
            if (event.target.closest("[data-new-note]")) {
                openNoteDialog({ onSaved: () => ctx.refresh() });
            }
        };
        return subscribeAutoRefresh(ctx, () => true);
    }

    const result = dataResult.value;
    const books = booksFrom(booksResult);

    if (result.unavailable) {
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "My Notes",
                description: "Thoughts to carry with you.",
                action: '<button class="button button-primary" type="button" data-new-note>+ New note</button>',
            })}
            ${offlineLibraryEmptyState({
                icon: "▧",
                title: isDeviceOffline() ? "Notes aren't saved offline yet" : "Notes unavailable right now",
                label: "notes",
                action: '<button class="button button-ghost" type="button" data-new-note>Draft a note</button>',
            })}
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        root.onclick = (event) => {
            if (event.target.closest("[data-new-note]")) {
                openNoteDialog({ onSaved: () => ctx.refresh() });
            }
        };
        return subscribeAutoRefresh(ctx, () => true);
    }

    const records = result.records || [];
    const count = result.total ?? records.length;
    const offlineMode = result.fromCache || !canUseApi();

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "My Notes",
            description: `${count} personal note${count === 1 ? "" : "s"} · thoughts to carry with you.`,
            action: `<button class="button button-primary" type="button" data-new-note>${iconSvg("plus", { size: 15 })}<span>New note</span></button>`,
        })}

        ${offlineMode ? offlineLibraryBanner("notes") : ""}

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
                                            ${offlineMode ? "View / Draft" : "Edit"}
                                        </button>
                                        <button
                                            class="text-button text-danger"
                                            type="button"
                                            data-delete="${Number(note.id)}"
                                            ${offlineMode ? 'disabled title="Reconnect to delete notes"' : ""}
                                        >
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

        if (!deleteButton || deleteButton.disabled) {
            return;
        }

        if (!canUseApi()) {
            toast("Reconnect to delete notes.", "info");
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
            updateCachedLibraryItem("notes", (items) =>
                items.filter((item) => Number(item.id) !== Number(deleteButton.dataset.delete)),
            );
            toast("Note deleted.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to delete this note.", "info");
        }
    };

    return subscribeAutoRefresh(ctx, () => offlineMode);
}

/* -------------------------------------------------------------------------
 * Reading history
 * ---------------------------------------------------------------------- */

export async function renderHistory(root, ctx) {
    const [booksResult, dataResult] = await Promise.allSettled([
        getBooks(),
        fetchLibraryCollection({
            collection: "reading_history",
            endpoint: "/api/reading-history/?limit=200",
            field: "reading_history",
            signal: ctx.signal,
        }),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    if (dataResult.status === "rejected") {
        const err = dataResult.reason;
        const isConnErr = ["offline", "network", "timeout"].includes(err?.kind);
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "Reading History",
                description: "Pick up where you left off.",
                action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
            })}
            ${
                isConnErr
                    ? offlineLibraryEmptyState({
                        icon: "◷",
                        title: "Reading history unavailable right now",
                        label: "reading history",
                    })
                    : errorView(
                        err?.message || "Unable to load reading history.",
                        '<button class="button button-primary" type="button" data-retry>Try again</button>',
                    )
            }
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return subscribeAutoRefresh(ctx, () => true);
    }

    const result = dataResult.value;
    const books = booksFrom(booksResult);

    if (result.unavailable) {
        root.innerHTML = `
            ${head({
                eyebrow: "MY LIBRARY",
                title: "Reading History",
                description: "Pick up where you left off.",
                action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
            })}
            ${offlineLibraryEmptyState({
                icon: "◷",
                title: isDeviceOffline() ? "Reading history isn't saved offline yet" : "Reading history unavailable right now",
                label: "reading history",
            })}
        `;
        root.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        return subscribeAutoRefresh(ctx, () => true);
    }

    const records = result.records || [];
    const count = result.total ?? records.length;
    const offlineMode = result.fromCache || !canUseApi();

    root.innerHTML = `
        ${head({
            eyebrow: "MY LIBRARY",
            title: "Reading History",
            description: `${count} recent chapter${count === 1 ? "" : "s"} · pick up where you left off.`,
            action: '<a class="button button-primary" href="#/read/JHN/3">Read Bible</a>',
        })}

        ${offlineMode ? offlineLibraryBanner("reading history") : ""}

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
                                    <div class="history-symbol" aria-hidden="true">${iconSvg("history", { size: 18 })}</div>

                                    <div class="history-main">
                                        <a class="library-reference" href="${readerHref(record)}">${escapeHtml(reference)}</a>
                                        <p class="history-meta">
                                            ${escapeHtml(lastVerse)} · ${escapeHtml(formatRelative(record.last_read_at))}
                                        </p>
                                    </div>

                                    <div class="library-actions">
                                        <a class="button button-ghost button-small" href="${readerHref(record)}">
                                            <span>Continue</span>
                                            ${iconSvg("arrowRight", { size: 13 })}
                                        </a>
                                        <button
                                            class="icon-button icon-button-danger"
                                            type="button"
                                            data-delete="${Number(record.id)}"
                                            aria-label="Delete history entry"
                                            title="${offlineMode ? "Reconnect to remove history" : "Delete history entry"}"
                                            ${offlineMode ? "disabled" : ""}
                                        >${iconSvg("trash", { size: 15 })}</button>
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

        if (!button || button.disabled) {
            return;
        }

        if (!canUseApi()) {
            toast("Reconnect to remove history entries.", "info");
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
            updateCachedLibraryItem("reading_history", (items) =>
                items.filter((item) => Number(item.id) !== Number(button.dataset.delete)),
            );
            toast("History entry removed.");
            ctx.refresh();
        } catch (error) {
            toast(error.message || "Unable to remove this entry.", "info");
        }
    };

    return subscribeAutoRefresh(ctx, () => offlineMode);
}
