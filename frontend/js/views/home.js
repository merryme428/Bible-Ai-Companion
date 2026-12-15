import { api } from "../api.js";
import {
    chapterVerses,
    DEFAULT_TRANSLATION,
    findVerse,
    getBooks,
    getChapter,
    getSelectedTranslation,
    getTranslations,
    referenceLabel,
    translationLabel,
} from "../data.js";
import { escapeHtml, formatRelative } from "../ui.js";

export default async function renderHome(root, ctx) {
    root.innerHTML = `
        <section class="page-intro">
            <div>
                <span class="eyebrow">YOUR STUDY SPACE</span>
                <h1>Welcome to <span>Sheep's.</span></h1>
                <p>
                    A peaceful space to explore Scripture,
                    reflect on God's Word, and grow in faith.
                </p>
            </div>
        </section>

        <section class="welcome-banner">
            <div class="welcome-content">
                <span class="banner-label">A MOMENT WITH THE WORD</span>

                <h2>
                    Make time for what
                    <span>truly matters.</span>
                </h2>

                <p>
                    Begin your Bible study journey one passage
                    at a time. Read, reflect, and discover
                    deeper meaning in Scripture.
                </p>

                <div class="banner-actions">
                    <a class="button banner-button" href="#/read/JHN/3">
                        Start reading <span aria-hidden="true">→</span>
                    </a>
                    <a class="banner-link" href="#/ai">
                        Ask Sheep's <span aria-hidden="true">✧</span>
                    </a>
                </div>
            </div>

            <div class="welcome-art" aria-hidden="true">
                <div class="art-orbit orbit-one"></div>
                <div class="art-orbit orbit-two"></div>

                <div class="art-book">
                    <span class="book-symbol">✧</span>
                    <span class="book-line"></span>
                    <span class="book-line short-line"></span>
                    <span class="book-line"></span>
                </div>

                <span class="art-star star-one">✦</span>
                <span class="art-star star-two">✧</span>
                <span class="art-star star-three">·</span>
            </div>
        </section>

        <section class="continue-section" id="home-continue" hidden></section>

        <section class="study-section">
            <div class="section-heading">
                <div>
                    <span class="eyebrow">EXPLORE SHEEP'S</span>
                    <h2>Your Study Space</h2>
                </div>

                <p>Everything you need for your Bible study.</p>
            </div>

            <div class="feature-grid">
                <a class="feature-card bible-card" href="#/read/JHN/3">
                    <div class="feature-top">
                        <div class="feature-icon">▤</div>
                        <span class="feature-category">SCRIPTURE</span>
                    </div>

                    <h3>Read the Bible</h3>

                    <p>
                        Explore Bible books, chapters, and verses
                        in one simple reading space.
                    </p>

                    <span class="feature-action">
                        Open reader <span aria-hidden="true">→</span>
                    </span>
                </a>

                <a class="feature-card ai-card" href="#/ai">
                    <div class="feature-top">
                        <div class="feature-icon">✧</div>
                        <span class="feature-category">COMPANION</span>
                    </div>

                    <h3>Sheep's</h3>
                    <p>
                        Ask questions, understand passages,
                        and explore biblical topics.
                    </p>

                    <span class="feature-action">
                        Open study <span aria-hidden="true">→</span>
                    </span>
                </a>

                <a class="feature-card library-card" href="#/bookmarks">
                    <div class="feature-top">
                        <div class="feature-icon">♡</div>
                        <span class="feature-category">PERSONAL LIBRARY</span>
                    </div>

                    <h3>Your Collection</h3>

                    <p>
                        Keep your favorite verses, highlights,
                        and personal Bible study notes together.
                    </p>

                    <span class="feature-action">
                        Open library <span aria-hidden="true">→</span>
                    </span>
                </a>
            </div>
        </section>

        <section class="reflection-card" id="home-verse">
            <div class="reflection-icon">✦</div>

            <div class="reflection-content">
                <span class="eyebrow">VERSE TO EXPLORE</span>
                <h2>John 3:16</h2>
                <p>
                    Take a moment to explore this passage
                    and reflect on its message of love.
                </p>
            </div>

            <span class="reflection-decoration">✧</span>
        </section>

        <footer class="page-footer">
            <p>Sheep's · A companion for your walk in faith.</p>
        </footer>
    `;

    const selectedTranslation = getSelectedTranslation();
    const historyPromise = ctx.sessionReady
        ? api.get("/api/reading-history/?limit=1")
        : Promise.resolve(null);

    const [booksResult, historyResult, chapterResult, translationsResult] = await Promise.allSettled([
        getBooks(selectedTranslation),
        historyPromise,
        getChapter("JHN", 3, selectedTranslation),
        getTranslations(),
    ]);

    if (!ctx.isCurrent()) {
        return;
    }

    const books = booksResult.status === "fulfilled" ? booksResult.value : { books: [], byId: {} };
    const translationsData = translationsResult.status === "fulfilled"
        ? translationsResult.value
        : { byId: {} };
    const selectedMeta = translationsData.byId[selectedTranslation];
    const selectedLabel = selectedMeta
        ? translationLabel(selectedMeta)
        : (selectedTranslation === DEFAULT_TRANSLATION ? "KJV" : selectedTranslation);

    if (historyResult.status === "fulfilled" && historyResult.value?.reading_history?.length) {
        const entry = historyResult.value.reading_history[0];
        const reference = referenceLabel(
            books.byId,
            entry.book_id,
            entry.chapter_number,
            entry.last_verse_number,
        );
        const entryTranslation = entry.translation_code || DEFAULT_TRANSLATION;
        const entryMeta = translationsData.byId[entryTranslation];
        const entryLabel = entryMeta
            ? translationLabel(entryMeta)
            : (entryTranslation === DEFAULT_TRANSLATION ? "KJV" : entryTranslation);

        const container = document.getElementById("home-continue");

        if (container) {
            container.hidden = false;
            container.innerHTML = `
                <div class="continue-card">
                    <div class="continue-symbol" aria-hidden="true">◷</div>
                    <div class="continue-copy">
                        <span class="eyebrow">CONTINUE READING</span>
                        <h2>${escapeHtml(reference)}</h2>
                        <p>Picked up ${escapeHtml(formatRelative(entry.last_read_at))}. ${escapeHtml(entryLabel)}.</p>
                    </div>
                    <a class="button button-primary" href="#/read/${encodeURIComponent(entry.book_id)}/${Number(entry.chapter_number)}?translation=${encodeURIComponent(entryTranslation)}">
                        Continue <span aria-hidden="true">→</span>
                    </a>
                </div>
            `;
        }
    }

    if (chapterResult.status === "fulfilled") {
        const verse = findVerse(chapterResult.value, 16);
        const container = document.getElementById("home-verse");

        if (verse && container) {
            const verses = chapterVerses(chapterResult.value);
            const total = verses.length;

            container.innerHTML = `
                <div class="reflection-icon">✦</div>

                <div class="reflection-content">
                    <span class="eyebrow">VERSE TO EXPLORE · ${escapeHtml(selectedLabel)}</span>
                    <h2>John 3:16</h2>
                    <p class="reflection-text">“${escapeHtml(verse.text)}”</p>

                    <div class="reflection-actions">
                        <a class="button button-primary" href="#/read/JHN/3?translation=${encodeURIComponent(selectedTranslation)}">
                            Read chapter (${total} verses)
                        </a>
                        <a class="button button-ghost" href="#/ai?draft=${encodeURIComponent(
                            `Help me understand John 3:16: “${verse.text}”`,
                        )}">
                            Ask AI <span aria-hidden="true">✧</span>
                        </a>
                    </div>
                </div>

                <span class="reflection-decoration">✧</span>
            `;
        }
    }
}
