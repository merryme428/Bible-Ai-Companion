/* Shared create/edit dialog for personal notes with offline draft protection. */

import { api } from "./api.js";
import { canUseApi, getConnectivity, subscribeConnectivity } from "./connectivity.js";
import {
    bookOptions,
    getBooks,
    getSelectedTranslation,
} from "./data.js";
import {
    clearNoteDraft,
    readNoteDraft,
    updateCachedLibraryItem,
    writeNoteDraft,
} from "./storage.js";
import {
    openDialog,
    setBusy,
    setFormError,
    toast,
} from "./ui.js";

let unsubscribeDialogConnectivity = null;

export async function openNoteDialog({ note = null, defaults = {}, onSaved = null } = {}) {
    const dialog = document.getElementById("note-dialog");
    const form = document.getElementById("note-form");
    const titleInput = document.getElementById("note-title");
    const contentInput = document.getElementById("note-content");
    const bookSelect = document.getElementById("note-book");
    const chapterInput = document.getElementById("note-chapter");
    const verseInput = document.getElementById("note-verse");
    const details = document.getElementById("note-reference-details");
    const heading = document.getElementById("note-dialog-title");
    const errorElement = document.getElementById("note-error");
    const saveButton = document.getElementById("note-save");

    if (!dialog || !form) {
        return;
    }

    if (typeof unsubscribeDialogConnectivity === "function") {
        unsubscribeDialogConnectivity();
        unsubscribeDialogConnectivity = null;
    }

    let books = [];

    try {
        const data = await getBooks();
        books = data.books;
    } catch (error) {
        books = [];
    }

    const noteId = note?.id || null;
    const savedDraft = readNoteDraft(noteId);

    const bookId = savedDraft?.bookId ?? note?.book_id ?? defaults.bookId ?? "";
    const chapter = savedDraft?.chapter ?? note?.chapter_number ?? defaults.chapter ?? "";
    const verse = savedDraft?.verse ?? note?.verse_number ?? defaults.verse ?? "";
    const translationId = note?.translation_code
        || defaults.translationId
        || getSelectedTranslation();

    bookSelect.innerHTML = bookOptions(books, bookId, { includeNone: true });
    heading.textContent = note ? "Edit note" : "New note";
    saveButton.textContent = note ? "Save changes" : "Save note";

    titleInput.value = savedDraft?.title ?? note?.title ?? defaults.title ?? "";
    contentInput.value = savedDraft?.content ?? note?.content ?? defaults.content ?? "";
    chapterInput.value = chapter || "";
    verseInput.value = verse || "";
    details.open = Boolean(bookId);

    function persistDraft() {
        const title = titleInput.value;
        const content = contentInput.value;
        const selectedBook = bookSelect.value;
        const selectedChapter = chapterInput.value;
        const selectedVerse = verseInput.value;

        if (!title.trim() && !content.trim()) {
            clearNoteDraft(noteId);
            return;
        }

        writeNoteDraft(noteId, {
            title,
            content,
            bookId: selectedBook,
            chapter: selectedChapter,
            verse: selectedVerse,
        });
    }

    function syncNoteSaveAvailability() {
        const info = getConnectivity();
        const onlineReady = canUseApi();
        saveButton.disabled = !onlineReady;

        if (!onlineReady) {
            errorElement.classList.add("is-calm");
            setFormError(
                errorElement,
                info.isOffline
                    ? "You're offline. Your note draft is preserved on this device, but saving to your library requires an internet connection."
                    : "Sheep's is temporarily unreachable. Your note draft is preserved — saving will re-enable automatically once reconnected.",
            );
        } else {
            errorElement.classList.remove("is-calm");
            if (savedDraft && !errorElement.dataset.hasValidationError) {
                errorElement.classList.add("is-calm");
                setFormError(errorElement, "Restored your unsaved draft.");
            } else if (!errorElement.dataset.hasValidationError) {
                setFormError(errorElement, "");
            }
        }
    }

    delete errorElement.dataset.hasValidationError;
    syncNoteSaveAvailability();

    titleInput.oninput = persistDraft;
    contentInput.oninput = persistDraft;
    bookSelect.onchange = persistDraft;
    chapterInput.oninput = persistDraft;
    verseInput.oninput = persistDraft;

    unsubscribeDialogConnectivity = subscribeConnectivity(() => {
        if (dialog.open) {
            syncNoteSaveAvailability();
        }
    });

    dialog.addEventListener(
        "close",
        () => {
            if (typeof unsubscribeDialogConnectivity === "function") {
                unsubscribeDialogConnectivity();
                unsubscribeDialogConnectivity = null;
            }
        },
        { once: true },
    );

    form.onsubmit = async (event) => {
        event.preventDefault();

        const title = titleInput.value.trim();
        const content = contentInput.value.trim();
        const selectedBook = bookSelect.value;
        const selectedChapter = Number.parseInt(chapterInput.value, 10) || null;
        const selectedVerse = Number.parseInt(verseInput.value, 10) || null;

        errorElement.classList.remove("is-calm");
        errorElement.dataset.hasValidationError = "true";

        if (!title) {
            setFormError(errorElement, "Give your note a title.");
            titleInput.focus();
            return;
        }

        if (!content) {
            setFormError(errorElement, "Write something in your note first.");
            contentInput.focus();
            return;
        }

        if (selectedBook && !selectedChapter) {
            setFormError(errorElement, "Choose a chapter for this Bible reference.");
            chapterInput.focus();
            return;
        }

        if (!selectedBook && (selectedChapter || selectedVerse)) {
            setFormError(errorElement, "Choose a book to attach this reference.");
            bookSelect.focus();
            return;
        }

        if (!canUseApi()) {
            persistDraft();
            delete errorElement.dataset.hasValidationError;
            syncNoteSaveAvailability();
            return;
        }

        const payload = { title, content };

        if (selectedBook) {
            payload.translation_code = translationId;
            payload.book_id = selectedBook;
            payload.chapter_number = selectedChapter;

            if (selectedVerse) {
                payload.verse_number = selectedVerse;
            }
        }

        delete errorElement.dataset.hasValidationError;
        setFormError(errorElement, "");
        setBusy(saveButton, true, "Saving…");

        try {
            if (note) {
                await api.put(`/api/notes/${note.id}`, payload);
                updateCachedLibraryItem("notes", (items) =>
                    items.map((item) =>
                        Number(item.id) === Number(note.id)
                            ? { ...item, ...payload, updated_at: new Date().toISOString() }
                            : item,
                    ),
                );
            } else {
                const res = await api.post("/api/notes/", payload);
                const createdNote = {
                    id: res?.note_id || Date.now(),
                    ...payload,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                };
                updateCachedLibraryItem("notes", (items) => [createdNote, ...items]);
            }

            clearNoteDraft(noteId);
            dialog.close();
            toast(note ? "Note updated." : "Note saved to your library.", "success");

            if (typeof onSaved === "function") {
                await onSaved();
            }
        } catch (error) {
            persistDraft();
            const isConnErr = ["offline", "network", "timeout"].includes(error?.kind);
            if (isConnErr) {
                errorElement.classList.add("is-calm");
                setFormError(
                    errorElement,
                    "Unable to save to the server right now. Your note draft has been preserved on this device.",
                );
            } else {
                setFormError(errorElement, error.message || "Unable to save this note.");
            }
        } finally {
            setBusy(saveButton, false);
            if (!canUseApi()) {
                saveButton.disabled = true;
            }
        }
    };

    openDialog(dialog);
    titleInput.focus();
    titleInput.select();
}
