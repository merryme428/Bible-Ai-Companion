import { api } from "../api.js";
import { canUseApi, getConnectivity, isDeviceOffline, subscribeConnectivity } from "../connectivity.js";
import {
    chapterVerses,
    clearDevotionalCache,
    DEFAULT_TRANSLATION,
    findVerse,
    getBooks,
    getChapter,
    getSelectedTranslation,
    getTodayDevotional,
    getTranslations,
    referenceLabel,
    translationLabel,
} from "../data.js";
import { readCachedLibrary, writeCachedLibrary } from "../storage.js";
import { iconSvg } from "../icons.js";
import { escapeHtml, formatRelative } from "../ui.js";
import {
    formatDevotionalDate,
    getPeriodEntry,
    isBackendInitializing,
    pickInitialPeriod,
    renderCompactAttribution,
    renderDevotionalCacheNote,
    renderDevotionalUnavailableCard,
    renderPeriodTabs,
} from "./devotional.js";

export default async function renderHome(root, ctx) {
    const devotionalLoadingText = isBackendInitializing()
        ? "Connecting..."
        : "Loading today's devotional…";
    root.innerHTML = `
        <section class="welcome-banner">
            <div class="welcome-content">
                <span class="banner-label">WELCOME TO SHEEP'S · YOUR STUDY SPACE</span>

                <h1>
                    Make time for what
                    <span>truly matters.</span>
                </h1>

                <p>
                    A calm space to read Scripture, reflect on daily devotionals,
                    and explore God's Word at your own pace.
                </p>

                <div class="banner-actions">
                    <a class="button banner-button" href="#/read/JHN/3">
                        <span>Start reading</span>
                        ${iconSvg("arrowRight", { size: 16 })}
                    </a>
                    <a class="button banner-button-secondary" href="#/ai">
                        ${iconSvg("sparkles", { size: 16 })}
                        <span>Ask Sheep's</span>
                    </a>
                </div>
            </div>

            <div class="welcome-art" aria-hidden="true">
                <div class="art-orbit orbit-one"></div>
                <div class="art-orbit orbit-two"></div>

                <div class="art-book">
                    <span class="book-symbol">${iconSvg("bookOpen", { size: 22 })}</span>
                    <span class="book-line"></span>
                    <span class="book-line short-line"></span>
                    <span class="book-line"></span>
                </div>

                <span class="art-star star-one">${iconSvg("sparkles", { size: 16 })}</span>
                <span class="art-star star-two"></span>
                <span class="art-star star-three"></span>
            </div>
        </section>

        <section class="continue-section" id="home-continue" hidden></section>

        <section class="devotional-section" id="home-devotional" aria-label="Daily Devotional">
            <div class="devotional-home-card devotional-home-loading" role="status" aria-live="polite">
                <span class="spinner" aria-hidden="true"></span>
                <span>${escapeHtml(devotionalLoadingText)}</span>
            </div>
        </section>

        <section class="study-section">
            <div class="section-heading">
                <div>
                    <span class="eyebrow">EXPLORE SHEEP'S</span>
                    <h2>Your Study Space</h2>
                </div>

                <p>Everything you need for calm, focused Bible study.</p>
            </div>

            <div class="feature-grid">
                <a class="feature-card bible-card" href="#/read/JHN/3">
                    <div class="feature-top">
                        <div class="feature-icon" aria-hidden="true">${iconSvg("bookOpen", { size: 20 })}</div>
                        <span class="feature-category">SCRIPTURE</span>
                    </div>

                    <h3>Read the Bible</h3>

                    <p>
                        Explore books, chapters, and verses across translations
                        in a quiet, readable layout.
                    </p>

                    <span class="feature-action">
                        <span>Open reader</span>
                        ${iconSvg("arrowRight", { size: 15 })}
                    </span>
                </a>

                <a class="feature-card ai-card" href="#/ai">
                    <div class="feature-top">
                        <div class="feature-icon" aria-hidden="true">${iconSvg("sparkles", { size: 20 })}</div>
                        <span class="feature-category">COMPANION</span>
                    </div>

                    <h3>Sheep's AI</h3>
                    <p>
                        Ask questions, unpack context, and think through passages
                        and biblical themes together.
                    </p>

                    <span class="feature-action">
                        <span>Start a conversation</span>
                        ${iconSvg("arrowRight", { size: 15 })}
                    </span>
                </a>

                <a class="feature-card library-card" href="#/bookmarks">
                    <div class="feature-top">
                        <div class="feature-icon" aria-hidden="true">${iconSvg("bookmark", { size: 20 })}</div>
                        <span class="feature-category">PERSONAL LIBRARY</span>
                    </div>

                    <h3>Your Collection</h3>

                    <p>
                        Keep your bookmarked verses, colour highlights,
                        and personal study notes in one place.
                    </p>

                    <span class="feature-action">
                        <span>Open library</span>
                        ${iconSvg("arrowRight", { size: 15 })}
                    </span>
                </a>
            </div>
        </section>

        <section class="reflection-card" id="home-verse">
            <div class="reflection-icon" aria-hidden="true">${iconSvg("sparkles", { size: 22 })}</div>

            <div class="reflection-content">
                <span class="eyebrow">VERSE TO EXPLORE</span>
                <h2>John 3:16</h2>
                <p>
                    Take a moment to explore this passage
                    and reflect on its message of love.
                </p>
            </div>
        </section>

        <footer class="page-footer">
            <p>Sheep's · A quiet companion for your walk in faith.</p>
        </footer>
    `;

    let devotionalPayload = null;
    let activeDevotionalPeriod = "am";
    let devotionalRetrying = false;
    let initialDevotionalPending = true;
    let sawUnavailableOrWaking = (() => {
        const current = getConnectivity();
        return Boolean(current.waking || current.status !== "online");
    })();
    let booksById = {};
    let translationsById = {};

    function renderHomeDevotionalCard() {
        const container = document.getElementById("home-devotional");
        if (!container) {
            return;
        }

        if (!devotionalPayload?.devotional?.periods?.length) {
            container.innerHTML = renderDevotionalUnavailableCard({ compact: true });
            return;
        }

        const devotional = devotionalPayload.devotional;
        const attribution = devotionalPayload.attribution;
        const meta = devotionalPayload.meta || {};
        const cacheMeta = devotionalPayload._cacheMeta || null;
        const periods = devotional.periods || [];
        const entry = getPeriodEntry(devotional, activeDevotionalPeriod);

        if (!entry) {
            container.innerHTML = renderDevotionalUnavailableCard({ compact: true });
            return;
        }

        const formattedDate = formatDevotionalDate(devotional);
        const periodLabel = entry.label || (entry.period === "pm" ? "Evening" : "Morning");
        const themeRef = entry.theme?.reference || "";
        const themeText = entry.theme?.text || "";
        const summary = entry.summary || "";
        const versesCount = Array.isArray(entry.verses) ? entry.verses.length : 0;
        const questionsCount = Array.isArray(entry.questions) ? entry.questions.length : 0;

        const metaPills = [];
        if (versesCount > 0) {
            metaPills.push(
                `${versesCount} supporting ${versesCount === 1 ? "passage" : "passages"}`,
            );
        }
        if (questionsCount > 0) {
            metaPills.push(
                `${questionsCount} reflection ${questionsCount === 1 ? "question" : "questions"}`,
            );
        }

        const cacheNoteMarkup = renderDevotionalCacheNote(cacheMeta, devotional, { compact: true });

        const noticeMarkup = !cacheNoteMarkup && meta.is_fallback && meta.fallback_notice
            ? `
                <div class="devotional-notice is-compact" role="status">
                    <span class="devotional-notice-icon" aria-hidden="true">·</span>
                    <p>${escapeHtml(meta.fallback_notice)}</p>
                </div>
            `
            : "";

        container.innerHTML = `
            <article class="devotional-home-card">
                <div class="devotional-home-head">
                    <div class="devotional-home-title">
                        <div class="devotional-eyebrow-row">
                            <span class="eyebrow">DAILY DEVOTIONAL</span>
                            <span class="devotional-date-dot" aria-hidden="true">·</span>
                            <span class="devotional-date-text">${escapeHtml(formattedDate)}</span>
                        </div>
                        <h2>${escapeHtml(devotional.title || "Christ Himself — A Daily Devotional")}</h2>
                    </div>

                    <div class="devotional-home-controls">
                        ${renderPeriodTabs(periods, entry.period)}
                    </div>
                </div>

                ${cacheNoteMarkup || noticeMarkup}

                ${themeRef || themeText ? `
                    <div class="devotional-home-verse">
                        <div class="devotional-home-verse-head">
                            <span class="devotional-period-tag">${escapeHtml(periodLabel)} Reading</span>
                            ${themeRef ? `<span class="reference-chip">${escapeHtml(themeRef)} · BSB</span>` : ""}
                        </div>
                        ${themeText ? `<blockquote class="devotional-home-quote">“${escapeHtml(themeText)}”</blockquote>` : ""}
                    </div>
                ` : ""}

                ${summary ? `<p class="devotional-home-summary">${escapeHtml(summary)}</p>` : ""}

                <div class="devotional-home-footer">
                    <div class="devotional-home-actions">
                        <a
                            class="button button-primary"
                            href="#/devotional?period=${encodeURIComponent(entry.period)}"
                        >
                            <span>Read Full Devotional</span>
                            ${iconSvg("arrowRight", { size: 15 })}
                        </a>
                        ${metaPills.length ? `
                            <span class="devotional-meta-summary">${escapeHtml(metaPills.join(" · "))}</span>
                        ` : ""}
                    </div>

                    ${renderCompactAttribution(attribution)}
                </div>
            </article>
        `;
    }

    function renderContinueCard(entry) {
        const container = document.getElementById("home-continue");
        if (!container || !entry) {
            return;
        }

        const reference = referenceLabel(
            booksById,
            entry.book_id,
            entry.chapter_number,
            entry.last_verse_number,
        );
        const entryTranslation = entry.translation_code || DEFAULT_TRANSLATION;
        const entryMeta = translationsById[entryTranslation];
        const entryLabel = entryMeta
            ? translationLabel(entryMeta)
            : (entryTranslation === DEFAULT_TRANSLATION ? "KJV" : entryTranslation);

        container.hidden = false;
        container.innerHTML = `
            <div class="continue-card">
                <div class="continue-symbol" aria-hidden="true">${iconSvg("history", { size: 20 })}</div>
                <div class="continue-copy">
                    <span class="eyebrow">CONTINUE READING</span>
                    <h2>${escapeHtml(reference)}</h2>
                    <p>Picked up ${escapeHtml(formatRelative(entry.last_read_at))} · <span class="continue-translation-pill">${escapeHtml(entryLabel)}</span></p>
                </div>
                <a class="button button-primary" href="#/read/${encodeURIComponent(entry.book_id)}/${Number(entry.chapter_number)}?translation=${encodeURIComponent(entryTranslation)}">
                    <span>Continue</span>
                    ${iconSvg("arrowRight", { size: 15 })}
                </a>
            </div>
        `;
    }

    function renderFeaturedVerse(chapterData, selectedTranslation) {
        const verse = findVerse(chapterData, 16);
        const container = document.getElementById("home-verse");

        if (!verse || !container) {
            return;
        }

        const selectedMeta = translationsById[selectedTranslation];
        const selectedLabel = selectedMeta
            ? translationLabel(selectedMeta)
            : (selectedTranslation === DEFAULT_TRANSLATION ? "KJV" : selectedTranslation);

        const verses = chapterVerses(chapterData);
        const total = verses.length;

        container.innerHTML = `
            <div class="reflection-icon" aria-hidden="true">${iconSvg("sparkles", { size: 22 })}</div>

            <div class="reflection-content">
                <span class="eyebrow">VERSE TO EXPLORE · ${escapeHtml(selectedLabel)}</span>
                <h2>John 3:16</h2>
                <p class="reflection-text">“${escapeHtml(verse.text)}”</p>

                <div class="reflection-actions">
                    <a class="button button-primary" href="#/read/JHN/3?translation=${encodeURIComponent(selectedTranslation)}">
                        ${iconSvg("bookOpen", { size: 15 })}
                        <span>Read chapter (${total} verses)</span>
                    </a>
                    <a class="button button-ghost" href="#/ai?draft=${encodeURIComponent(
                        `Help me understand John 3:16: “${verse.text}”`,
                    )}">
                        ${iconSvg("sparkles", { size: 15 })}
                        <span>Ask AI</span>
                    </a>
                </div>
            </div>
        `;
    }

    async function retryDevotionalLoad({ silent = false } = {}) {
        if (devotionalRetrying) {
            return;
        }
        devotionalRetrying = true;

        const container = document.getElementById("home-devotional");
        clearDevotionalCache({ keepStored: true });

        if (!silent && container) {
            container.innerHTML = `
                <div class="devotional-home-card devotional-home-loading" role="status" aria-live="polite">
                    <span class="spinner" aria-hidden="true"></span>
                    <span>Loading today's devotional…</span>
                </div>
            `;
        }

        try {
            const nextPayload = await getTodayDevotional({ force: true, signal: ctx.signal });
            if (!ctx.isCurrent()) {
                return;
            }
            devotionalPayload = nextPayload;
            activeDevotionalPeriod = pickInitialPeriod(devotionalPayload.devotional);
            renderHomeDevotionalCard();
        } catch (error) {
            if (!ctx.isCurrent() || ctx.signal?.aborted) {
                return;
            }
            if (!devotionalPayload) {
                renderHomeDevotionalCard();
            }
        } finally {
            devotionalRetrying = false;
        }
    }

    async function loadContinueHistory() {
        const cached = readCachedLibrary("reading_history");
        if (cached?.items?.length) {
            renderContinueCard(cached.items[0]);
        }

        if (!canUseApi()) {
            return;
        }

        try {
            const data = await api.get("/api/reading-history/?limit=1", { signal: ctx.signal });
            if (!ctx.isCurrent()) {
                return;
            }

            if (data?.reading_history?.length) {
                if (!cached?.items?.length) {
                    writeCachedLibrary("reading_history", data.reading_history, data.total);
                }
                renderContinueCard(data.reading_history[0]);
            }
        } catch (error) {
            /* Cached reading history (if any) already displayed. */
        }
    }

    const handleHomeClick = (event) => {
        const tab = event.target.closest("#home-devotional [data-devotional-period]");
        if (tab && devotionalPayload) {
            const nextPeriod = tab.dataset.devotionalPeriod;
            if (nextPeriod && nextPeriod !== activeDevotionalPeriod) {
                activeDevotionalPeriod = nextPeriod;
                renderHomeDevotionalCard();
            }
            return;
        }

        const retry = event.target.closest("#home-devotional [data-devotional-retry]");
        if (retry) {
            retryDevotionalLoad();
        }
    };

    root.addEventListener("click", handleHomeClick);

    const selectedTranslation = getSelectedTranslation();

    const unsubscribe = subscribeConnectivity((info) => {
        if (!ctx.isCurrent()) {
            return;
        }

        if (info.waking || info.status !== "online") {
            sawUnavailableOrWaking = true;
        }

        if (info.status === "online" && !info.waking) {
            // Automatically retry devotional when connectivity returns.
            if (
                (!devotionalPayload || devotionalPayload._cacheMeta?.fromCache)
                && (!initialDevotionalPending || sawUnavailableOrWaking)
            ) {
                sawUnavailableOrWaking = false;
                retryDevotionalLoad({ silent: Boolean(devotionalPayload) });
            }

            if (info.canUseApi) {
                loadContinueHistory();
            }

            // Hydrate featured verse if it wasn't cached earlier.
            if (!document.querySelector("#home-verse .reflection-text")) {
                getChapter("JHN", 3, selectedTranslation, { signal: ctx.signal })
                    .then((chapterData) => {
                        if (ctx.isCurrent()) {
                            renderFeaturedVerse(chapterData, selectedTranslation);
                        }
                    })
                    .catch(() => {});
            }
            return;
        }

        // Update offline / reconnecting wording without disrupting layout.
        if (!devotionalPayload || devotionalPayload._cacheMeta?.fromCache) {
            renderHomeDevotionalCard();
        }
    });

    const [
        booksResult,
        chapterResult,
        translationsResult,
        devotionalResult,
    ] = await Promise.allSettled([
        getBooks(selectedTranslation),
        getChapter("JHN", 3, selectedTranslation, { signal: ctx.signal }),
        getTranslations(),
        getTodayDevotional({ signal: ctx.signal }),
    ]);

    if (!ctx.isCurrent()) {
        unsubscribe();
        root.removeEventListener("click", handleHomeClick);
        return;
    }

    if (booksResult.status === "fulfilled") {
        booksById = booksResult.value.byId || {};
    }

    if (translationsResult.status === "fulfilled") {
        translationsById = translationsResult.value.byId || {};
    }

    initialDevotionalPending = false;
    if (devotionalResult.status === "fulfilled" && devotionalResult.value?.devotional) {
        if (!devotionalPayload || devotionalPayload._cacheMeta?.fromCache) {
            devotionalPayload = devotionalResult.value;
            activeDevotionalPeriod = pickInitialPeriod(devotionalPayload.devotional);
        }
    } else if (!devotionalPayload) {
        devotionalPayload = null;
    }
    renderHomeDevotionalCard();

    if (chapterResult.status === "fulfilled") {
        renderFeaturedVerse(chapterResult.value, selectedTranslation);
    }

    // Load reading history from cache immediately, and from API when connected.
    loadContinueHistory();

    // Never leave the devotional spinner hanging if offline.
    if (isDeviceOffline() && !devotionalPayload) {
        renderHomeDevotionalCard();
    }

    return () => {
        unsubscribe();
        root.removeEventListener("click", handleHomeClick);
    };
}
