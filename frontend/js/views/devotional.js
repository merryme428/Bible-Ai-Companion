/*
 * Daily Devotional view and shared rendering helpers.
 *
 * Displays pre-written English daily devotional content fetched via Sheep's
 * backend from the Christ Himself API (CC BY-NC-SA 4.0). No AI providers are
 * called by this module.
 */

import { clearDevotionalCache, getTodayDevotional } from "../data.js";
import { escapeHtml } from "../ui.js";

const DEFAULT_ATTRIBUTION = {
    source_name: "Christ Himself — A Daily Devotional",
    source_url: "https://christhimself.com/",
    author: "Steve Moitozo",
    copyright: "© 2026 Steve Moitozo",
    license_name: "CC BY-NC-SA 4.0",
    license_full_name:
        "Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International",
    license_url: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
    scripture_translation: "Berean Standard Bible (BSB)",
    verse_schedule: "Daily Light on the Path (Bagster Family, London)",
};

export function formatDevotionalDate(devotional) {
    const rawDate = String(devotional?.date || "").trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDate);

    if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]) - 1;
        const day = Number(match[3]);
        const localDate = new Date(year, month, day);

        if (!Number.isNaN(localDate.getTime())) {
            return localDate.toLocaleDateString("en-US", {
                weekday: "long",
                month: "long",
                day: "numeric",
                year: "numeric",
            });
        }
    }

    if (devotional?.month && devotional?.day) {
        return `${devotional.month} ${devotional.day}`;
    }

    return "Today";
}

export function pickInitialPeriod(devotional, requestedPeriod = null) {
    const periods = Array.isArray(devotional?.periods) ? devotional.periods : [];
    const available = periods.map((item) => item.period).filter(Boolean);

    if (requestedPeriod && available.includes(requestedPeriod)) {
        return requestedPeriod;
    }

    const localPreferred = new Date().getHours() >= 12 ? "pm" : "am";
    if (available.includes(localPreferred)) {
        return localPreferred;
    }

    if (devotional?.default_period && available.includes(devotional.default_period)) {
        return devotional.default_period;
    }

    return available[0] || "am";
}

export function getPeriodEntry(devotional, periodCode) {
    const periods = Array.isArray(devotional?.periods) ? devotional.periods : [];
    return (
        periods.find((item) => item.period === periodCode)
        || periods[0]
        || null
    );
}

export function renderPeriodTabs(periods, activePeriod) {
    if (!Array.isArray(periods) || periods.length < 2) {
        const single = periods?.[0];
        if (!single) {
            return "";
        }
        return `<span class="devotional-period-badge">${escapeHtml(single.label || "Daily")}</span>`;
    }

    return `
        <div class="devotional-tabs" role="tablist" aria-label="Devotional edition">
            ${periods
                .map((item) => {
                    const isActive = item.period === activePeriod;
                    const label = item.label || (item.period === "pm" ? "Evening" : "Morning");
                    return `
                        <button
                            type="button"
                            role="tab"
                            class="devotional-tab${isActive ? " is-active" : ""}"
                            data-devotional-period="${escapeHtml(item.period)}"
                            aria-selected="${isActive ? "true" : "false"}"
                        >
                            ${escapeHtml(label)}
                        </button>
                    `;
                })
                .join("")}
        </div>
    `;
}

export function renderCompactAttribution(rawAttribution) {
    const attr = { ...DEFAULT_ATTRIBUTION, ...(rawAttribution || {}) };

    return `
        <p class="devotional-attribution-compact">
            Content from
            <a href="${escapeHtml(attr.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(attr.source_name)}</a>
            by ${escapeHtml(attr.author)} (${escapeHtml(attr.copyright)}) ·
            Licensed under
            <a href="${escapeHtml(attr.license_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(attr.license_name)}</a>
            (NonCommercial · ShareAlike).
        </p>
    `;
}

export function renderDevotionalUnavailableCard({ compact = false } = {}) {
    return `
        <div class="devotional-fallback-card${compact ? " is-compact" : ""}">
            <div class="devotional-fallback-copy">
                <span class="eyebrow">DAILY DEVOTIONAL</span>
                <h3>Today's devotional is temporarily unavailable</h3>
                <p>
                    We couldn't reach the daily devotional feed right now.
                    Please try again in a moment, or read today's reflection directly on
                    <a href="https://christhimself.com/" target="_blank" rel="noopener noreferrer">Christ Himself</a>.
                </p>
            </div>
            <div class="devotional-fallback-actions">
                <button type="button" class="button button-primary" data-devotional-retry>
                    Try again
                </button>
            </div>
        </div>
    `;
}

function renderFullAttributionCard(rawAttribution, audioUrl) {
    const attr = { ...DEFAULT_ATTRIBUTION, ...(rawAttribution || {}) };
    const safeAudioLink = typeof audioUrl === "string" && audioUrl.startsWith("https://")
        ? `
            <a
                class="button button-ghost button-small"
                href="https://christhimself.com/listen/"
                target="_blank"
                rel="noopener noreferrer"
            >
                Listen on Christ Himself <span aria-hidden="true">↗</span>
            </a>
        `
        : "";

    return `
        <section class="devotional-card devotional-license-card" aria-label="Attribution and licensing">
            <div class="devotional-license-head">
                <div>
                    <span class="eyebrow">ATTRIBUTION &amp; LICENSE</span>
                    <h2>Source &amp; Copyright</h2>
                </div>
                <div class="devotional-license-links">
                    ${safeAudioLink}
                    <a
                        class="button button-ghost button-small"
                        href="${escapeHtml(attr.source_url)}"
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        Visit christhimself.com <span aria-hidden="true">↗</span>
                    </a>
                </div>
            </div>

            <div class="devotional-license-body">
                <p>
                    Original devotional reflections and guided reflection questions are provided by
                    <a href="${escapeHtml(attr.source_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(attr.source_name)}</a>,
                    created by <strong>${escapeHtml(attr.author)}</strong> (${escapeHtml(attr.copyright)}).
                </p>
                <p>
                    Devotional content is licensed under
                    <a href="${escapeHtml(attr.license_url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(attr.license_full_name)} (${escapeHtml(attr.license_name)})</a>.
                    You may share and adapt the material for noncommercial purposes with appropriate attribution and under the same license.
                </p>
                <p class="devotional-license-meta">
                    Scripture quotations: ${escapeHtml(attr.scripture_translation)} (Public Domain).
                    Daily reading schedule: ${escapeHtml(attr.verse_schedule)}.
                </p>
            </div>
        </section>
    `;
}

function renderFullDevotionalContent(container, payload, activePeriod, ctx) {
    const devotional = payload.devotional;
    const attribution = payload.attribution;
    const meta = payload.meta || {};
    const periods = devotional.periods || [];
    const entry = getPeriodEntry(devotional, activePeriod);

    ctx?.parkTextSizeControl?.();

    if (!entry) {
        container.innerHTML = renderDevotionalUnavailableCard();
        return;
    }

    const formattedDate = formatDevotionalDate(devotional);
    const periodLabel = entry.label || (entry.period === "pm" ? "Evening" : "Morning");
    const themeRef = entry.theme?.reference || "";
    const themeText = entry.theme?.text || "";
    const summary = entry.summary || "";
    const verses = Array.isArray(entry.verses) ? entry.verses : [];
    const questions = Array.isArray(entry.questions) ? entry.questions : [];
    const scriptureCredit = attribution?.scripture_translation || DEFAULT_ATTRIBUTION.scripture_translation;

    const fallbackNotice = meta.is_fallback && meta.fallback_notice
        ? `
            <div class="devotional-notice" role="status">
                <span class="devotional-notice-icon" aria-hidden="true">!</span>
                <p>${escapeHtml(meta.fallback_notice)}</p>
            </div>
        `
        : "";

    const themeSection = themeRef || themeText
        ? `
            <div class="devotional-hero-verse">
                <div class="devotional-hero-meta">
                    <span class="devotional-hero-eyebrow">${escapeHtml(periodLabel.toUpperCase())} THEME SCRIPTURE</span>
                    ${themeRef ? `<span class="devotional-hero-ref">${escapeHtml(themeRef)} · BSB</span>` : ""}
                </div>
                ${themeText ? `<blockquote class="devotional-hero-quote">“${escapeHtml(themeText)}”</blockquote>` : ""}
            </div>
        `
        : "";

    const reflectionSection = summary
        ? `
            <div class="devotional-reflection-body">
                <span class="eyebrow">DEVOTIONAL REFLECTION</span>
                <h2>${escapeHtml(entry.title || `${periodLabel} Devotional`)}</h2>
                <p class="devotional-prose">${escapeHtml(summary)}</p>
            </div>
        `
        : "";

    const versesCard = verses.length
        ? `
            <section class="devotional-card devotional-passages-card" aria-label="Supporting Scripture passages">
                <div class="devotional-card-head">
                    <div>
                        <span class="eyebrow">SUPPORTING SCRIPTURE</span>
                        <h2>Passages to Read</h2>
                    </div>
                    <span class="devotional-count-pill">${verses.length} ${verses.length === 1 ? "passage" : "passages"} · ${escapeHtml(scriptureCredit)}</span>
                </div>

                <ol class="devotional-verse-list">
                    ${verses
                        .map(
                            (verse) => `
                                <li class="devotional-verse-item">
                                    ${verse.reference ? `<span class="reference-chip">${escapeHtml(verse.reference)}</span>` : ""}
                                    ${verse.text ? `<p class="devotional-verse-text">${escapeHtml(verse.text)}</p>` : ""}
                                </li>
                            `,
                        )
                        .join("")}
                </ol>
            </section>
        `
        : "";

    const questionsCard = questions.length
        ? `
            <section class="devotional-card devotional-questions-card" aria-label="Reflection questions">
                <div class="devotional-card-head">
                    <div>
                        <span class="eyebrow">GUIDED REFLECTION</span>
                        <h2>Questions for Prayer &amp; Reflection</h2>
                    </div>
                    <span class="devotional-count-pill">${questions.length} ${questions.length === 1 ? "prompt" : "prompts"}</span>
                </div>

                <div class="devotional-question-grid">
                    ${questions
                        .map(
                            (question, index) => `
                                <article class="devotional-question-item">
                                    <div class="devotional-question-top">
                                        <span class="devotional-question-num">0${index + 1}</span>
                                        <h3>${escapeHtml(question.label || "Reflect")}</h3>
                                    </div>
                                    <p>${escapeHtml(question.prompt)}</p>
                                </article>
                            `,
                        )
                        .join("")}
                </div>
            </section>
        `
        : "";

    container.innerHTML = `
        <header class="devotional-page-head">
            <div class="devotional-page-title">
                <a class="devotional-back-link" href="#/home">
                    <span aria-hidden="true">←</span> Back to Home
                </a>
                <span class="eyebrow">DAILY DEVOTIONAL</span>
                <h1>${escapeHtml(devotional.title || DEFAULT_ATTRIBUTION.source_name)}</h1>
                <p class="devotional-date-line">${escapeHtml(formattedDate)}</p>
            </div>
            <div class="devotional-page-controls">
                ${renderPeriodTabs(periods, entry.period)}
                <div class="text-size-slot" data-text-size-slot></div>
            </div>
        </header>

        ${fallbackNotice}

        <section class="devotional-card devotional-main-card">
            ${themeSection}
            ${reflectionSection}
        </section>

        ${versesCard}
        ${questionsCard}
        ${renderFullAttributionCard(attribution, entry.audio_url)}

        <footer class="page-footer">
            <p>Sheep's · A companion for your walk in faith.</p>
        </footer>
    `;

    ctx?.mountTextSizeControl?.(container.querySelector("[data-text-size-slot]"));
}

export default async function renderDevotional(root, ctx, route) {
    const requestedPeriod = route?.query?.get("period")?.toLowerCase() || null;

    root.innerHTML = `
        <div class="devotional-page" id="devotional-page">
            <div class="view-loading" role="status" aria-live="polite">
                <span class="spinner" aria-hidden="true"></span>
                <span>Loading today's devotional…</span>
            </div>
        </div>
    `;

    const container = document.getElementById("devotional-page");
    let payload = null;
    let activePeriod = requestedPeriod || "am";

    async function load({ force = false } = {}) {
        if (force) {
            clearDevotionalCache();
            ctx.parkTextSizeControl?.();
            if (container) {
                container.innerHTML = `
                    <div class="view-loading" role="status" aria-live="polite">
                        <span class="spinner" aria-hidden="true"></span>
                        <span>Loading today's devotional…</span>
                    </div>
                `;
            }
        }

        try {
            payload = await getTodayDevotional({ force, signal: ctx.signal });
        } catch (error) {
            if (!ctx.isCurrent() || ctx.signal?.aborted) {
                return;
            }

            ctx.parkTextSizeControl?.();
            if (container) {
                container.innerHTML = `
                    <header class="devotional-page-head">
                        <div class="devotional-page-title">
                            <a class="devotional-back-link" href="#/home">
                                <span aria-hidden="true">←</span> Back to Home
                            </a>
                            <span class="eyebrow">DAILY DEVOTIONAL</span>
                            <h1>Daily Devotional</h1>
                        </div>
                        <div class="devotional-page-controls">
                            <div class="text-size-slot" data-text-size-slot></div>
                        </div>
                    </header>
                    ${renderDevotionalUnavailableCard()}
                `;
                ctx.mountTextSizeControl?.(container.querySelector("[data-text-size-slot]"));
            }
            return;
        }

        if (!ctx.isCurrent()) {
            return;
        }

        activePeriod = pickInitialPeriod(payload.devotional, requestedPeriod);
        renderFullDevotionalContent(container, payload, activePeriod, ctx);
    }

    const handleClick = (event) => {
        const tab = event.target.closest("[data-devotional-period]");
        if (tab && payload) {
            const nextPeriod = tab.dataset.devotionalPeriod;
            if (nextPeriod && nextPeriod !== activePeriod) {
                activePeriod = nextPeriod;
                renderFullDevotionalContent(container, payload, activePeriod, ctx);
                try {
                    window.history.replaceState(
                        null,
                        "",
                        `#/devotional?period=${encodeURIComponent(activePeriod)}`,
                    );
                } catch (error) {
                    /* History update is optional. */
                }
            }
            return;
        }

        const retry = event.target.closest("[data-devotional-retry]");
        if (retry) {
            load({ force: true });
        }
    };

    root.addEventListener("click", handleClick);
    await load();

    return () => {
        root.removeEventListener("click", handleClick);
    };
}
