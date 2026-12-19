/*
 * Daily Devotional view and shared rendering helpers.
 *
 * Displays pre-written English daily devotional content fetched via Sheep's
 * backend from the Christ Himself API (CC BY-NC-SA 4.0). No AI providers are
 * called by this module.
 */

import { getConnectivity, subscribeConnectivity } from "../connectivity.js";
import { clearDevotionalCache, getTodayDevotional } from "../data.js";
import { iconSvg } from "../icons.js";
import { openNoteDialog } from "../note-dialog.js";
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
                    const periodIcon = item.period === "pm"
                        ? iconSvg("moon", { size: 14 })
                        : iconSvg("sunrise", { size: 14 });
                    return `
                        <button
                            type="button"
                            role="tab"
                            class="devotional-tab${isActive ? " is-active" : ""}"
                            data-devotional-period="${escapeHtml(item.period)}"
                            aria-selected="${isActive ? "true" : "false"}"
                        >
                            ${periodIcon}
                            <span>${escapeHtml(label)}</span>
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

export function renderDevotionalCacheNote(cacheMeta, devotional, { compact = false } = {}) {
    if (!cacheMeta?.fromCache) {
        return "";
    }

    const formatted = formatDevotionalDate(devotional);
    const isOffline = cacheMeta.reason === "offline" || getConnectivity().isOffline;

    let copy = "";
    if (cacheMeta.isStaleDate) {
        copy = isOffline
            ? `Showing your saved devotional from ${formatted}. Today's edition will load when you're back online.`
            : `Showing your saved devotional from ${formatted}. Updating when the service responds.`;
    } else if (isOffline) {
        copy = "Saved on this device for offline reading.";
    } else {
        copy = "Showing saved devotional while reconnecting.";
    }

    return `
        <div class="offline-inline-note${compact ? " is-compact" : ""}" role="status">
            <span class="offline-inline-dot" aria-hidden="true"></span>
            <p>${escapeHtml(copy)}</p>
        </div>
    `;
}

export function isBackendInitializing(connectivity = getConnectivity()) {
    return !connectivity.isOffline && (
        Boolean(connectivity.waking)
        || Boolean(connectivity.checking)
        || (connectivity.status === "online" && !connectivity.sessionReady)
    );
}

export function renderDevotionalUnavailableCard({ compact = false } = {}) {
    const connectivity = getConnectivity();
    const isOffline = connectivity.isOffline;
    const isConnecting = isBackendInitializing(connectivity);

    if (compact) {
        const message = isOffline
            ? "Available once you're back online. Previously opened devotionals stay saved here."
            : (isConnecting
                ? "Connecting... Today's devotional will appear automatically once ready."
                : "Today's devotional is temporarily unreachable and will refresh automatically.");

        return `
            <div class="devotional-offline-strip" role="status">
                <div class="devotional-offline-copy">
                    <span class="devotional-offline-symbol" aria-hidden="true">${iconSvg("sunrise", { size: 17 })}</span>
                    <div class="devotional-offline-text">
                        <span class="eyebrow">DAILY DEVOTIONAL</span>
                        <p>${escapeHtml(message)}</p>
                    </div>
                </div>
                ${
                    isOffline
                        ? '<span class="offline-subtle-tag">Offline</span>'
                        : (isConnecting
                            ? '<span class="offline-subtle-tag">Connecting...</span>'
                            : '<button type="button" class="button button-ghost button-small" data-devotional-retry>Retry</button>')
                }
            </div>
        `;
    }

    const title = isOffline
        ? "Today's devotional isn't saved offline yet"
        : (isConnecting
            ? "Connecting..."
            : "Today's devotional is temporarily unreachable");

    const description = isOffline
        ? "Connect to the internet to load today's devotional. Once opened, it will remain available offline on this device."
        : (isConnecting
            ? "Connecting to Sheep's server. Today's devotional will load automatically in a moment."
            : "Sheep's couldn't reach the daily devotional right now. It will retry automatically once the service responds.");

    return `
        <div class="devotional-fallback-card">
            <div class="devotional-fallback-copy">
                <span class="eyebrow">DAILY DEVOTIONAL</span>
                <h3>${escapeHtml(title)}</h3>
                <p>${escapeHtml(description)}</p>
            </div>
            <div class="devotional-fallback-actions">
                ${
                    isOffline
                        ? '<a class="button button-ghost" href="#/read/JHN/3">Open Bible Reader</a>'
                        : (isConnecting
                            ? '<span class="offline-subtle-tag">Connecting...</span>'
                            : '<button type="button" class="button button-primary" data-devotional-retry>Try again</button>')
                }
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
                <span>Listen on Christ Himself</span>
                ${iconSvg("externalLink", { size: 13 })}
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
                        <span>Visit christhimself.com</span>
                        ${iconSvg("externalLink", { size: 13 })}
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
    const cacheMeta = payload._cacheMeta || null;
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

    const cacheNotice = renderDevotionalCacheNote(cacheMeta, devotional);

    const fallbackNotice = !cacheNotice && meta.is_fallback && meta.fallback_notice
        ? `
            <div class="devotional-notice" role="status">
                <span class="devotional-notice-icon" aria-hidden="true">·</span>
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
                                    <div class="devotional-question-actions">
                                        <button
                                            type="button"
                                            class="text-button devotional-action-link"
                                            data-journal-question="${index}"
                                        >
                                            ${iconSvg("edit", { size: 13 })}
                                            <span>Journal a note</span>
                                        </button>
                                        <a
                                            class="text-button devotional-action-link"
                                            href="#/ai?draft=${encodeURIComponent(
                                                `Help me reflect on this devotional question (${formattedDate} · ${periodLabel}): ${question.prompt}`,
                                            )}"
                                        >
                                            ${iconSvg("sparkles", { size: 13 })}
                                            <span>Explore with AI</span>
                                        </a>
                                    </div>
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
                    ${iconSvg("arrowLeft", { size: 15 })}
                    <span>Back to Home</span>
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

        ${cacheNotice || fallbackNotice}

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
    const initialLoadingText = isBackendInitializing()
        ? "Connecting..."
        : "Loading today's devotional…";

    root.innerHTML = `
        <div class="devotional-page" id="devotional-page">
            <div class="view-loading" role="status" aria-live="polite">
                <span class="spinner" aria-hidden="true"></span>
                <span>${escapeHtml(initialLoadingText)}</span>
            </div>
        </div>
    `;

    const container = document.getElementById("devotional-page");
    let payload = null;
    let activePeriod = requestedPeriod || "am";
    let loading = false;
    let pendingReload = false;
    let sawUnavailableOrWaking = (() => {
        const current = getConnectivity();
        return Boolean(current.waking || current.status !== "online");
    })();

    function renderUnavailableState() {
        ctx.parkTextSizeControl?.();
        if (!container) {
            return;
        }

        container.innerHTML = `
            <header class="devotional-page-head">
                <div class="devotional-page-title">
                    <a class="devotional-back-link" href="#/home">
                        ${iconSvg("arrowLeft", { size: 15 })}
                        <span>Back to Home</span>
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

    async function load({ force = false, silent = false } = {}) {
        if (loading) {
            return;
        }
        loading = true;

        if (force && !silent) {
            clearDevotionalCache({ keepStored: true });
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
            loading = false;
            if (!ctx.isCurrent() || ctx.signal?.aborted) {
                return;
            }

            if (pendingReload) {
                pendingReload = false;
                load({ force: true, silent: Boolean(payload) });
                return;
            }

            if (!payload) {
                renderUnavailableState();
            }
            return;
        }

        loading = false;

        if (!ctx.isCurrent()) {
            return;
        }

        if (pendingReload && payload?._cacheMeta?.fromCache) {
            pendingReload = false;
            load({ force: true, silent: true });
            return;
        }
        pendingReload = false;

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

        const journalBtn = event.target.closest("[data-journal-question]");
        if (journalBtn && payload) {
            const entry = getPeriodEntry(payload.devotional, activePeriod);
            const idx = Number(journalBtn.dataset.journalQuestion);
            const question = entry?.questions?.[idx];
            if (question) {
                const formatted = formatDevotionalDate(payload.devotional);
                const periodLabel = entry.label || (entry.period === "pm" ? "Evening" : "Morning");
                openNoteDialog({
                    defaults: {
                        title: `${question.label || "Devotional Reflection"} — ${formatted}`,
                        content: `${periodLabel} Devotional Prompt:\n${question.prompt}\n\nReflection:\n`,
                    },
                });
            }
            return;
        }

        const retry = event.target.closest("[data-devotional-retry]");
        if (retry) {
            load({ force: true });
        }
    };

    const unsubscribe = subscribeConnectivity((info) => {
        if (!ctx.isCurrent()) {
            return;
        }

        if (info.waking || info.status !== "online") {
            sawUnavailableOrWaking = true;
        }

        if (info.status === "online" && !info.waking && (!payload || payload._cacheMeta?.fromCache)) {
            if (loading) {
                if (sawUnavailableOrWaking) {
                    pendingReload = true;
                }
            } else {
                sawUnavailableOrWaking = false;
                load({ force: true, silent: Boolean(payload) });
            }
            return;
        }

        // Refresh compact offline copy when transitioning between offline / reconnecting.
        if (!payload) {
            renderUnavailableState();
        } else if (payload._cacheMeta?.fromCache) {
            renderFullDevotionalContent(container, payload, activePeriod, ctx);
        }
    });

    root.addEventListener("click", handleClick);
    await load();

    return () => {
        unsubscribe();
        root.removeEventListener("click", handleClick);
    };
}
