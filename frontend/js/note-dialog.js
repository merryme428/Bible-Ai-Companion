/* Shared create/edit dialog for personal notes. */

import { api } from "./api.js";
import {
    bookOptions,
    getBooks,
    getSelectedTranslation,
} from "./data.js";
import {
    openDialog,
    setBusy,
    setFormError,
    toast,
} from "./ui.js";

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

    let books = [];

    try {
        const data = await getBooks();
        books = data.books;
    } catch (error) {
        books = [];
    }

    const bookId = note?.book_id || defaults.bookId || "";
    const chapter = note?.chapter_number ?? defaults.chapter ?? "";
    const verse = note?.verse_number ?? defaults.verse ?? "";
    const translationId = note?.translation_code
        || defaults.translationId
        || getSelectedTranslation();

    bookSelect.innerHTML = bookOptions(books, bookId, { includeNone: true });
    heading.textContent = note ? "Edit note" : "New note";
    saveButton.textContent = note ? "Save changes" : "Save note";

    titleInput.value = note?.title || defaults.title || "";
    contentInput.value = note?.content || defaults.content || "";
    chapterInput.value = chapter || "";
    verseInput.value = verse || "";
    details.open = Boolean(bookId);
    setFormError(errorElement, "");

    form.onsubmit = async (event) => {
        event.preventDefault();

        const title = titleInput.value.trim();
        const content = contentInput.value.trim();
        const selectedBook = bookSelect.value;
        const selectedChapter = Number.parseInt(chapterInput.value, 10) || null;
        const selectedVerse = Number.parseInt(verseInput.value, 10) || null;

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

        const payload = { title, content };

        if (selectedBook) {
            payload.translation_code = translationId;
            payload.book_id = selectedBook;
            payload.chapter_number = selectedChapter;

            if (selectedVerse) {
                payload.verse_number = selectedVerse;
            }
        }

        setFormError(errorElement, "");
        setBusy(saveButton, true, "Saving…");

        try {
            if (note) {
                await api.put(`/api/notes/${note.id}`, payload);
            } else {
                await api.post("/api/notes/", payload);
            }

            dialog.close();
            toast(note ? "Note updated." : "Note saved to your library.", "success");

            if (typeof onSaved === "function") {
                await onSaved();
            }
        } catch (error) {
            setFormError(errorElement, error.message || "Unable to save this note.");
        } finally {
            setBusy(saveButton, false);
        }
    };

    openDialog(dialog);
    titleInput.focus();
    titleInput.select();
}
