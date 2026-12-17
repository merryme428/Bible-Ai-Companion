/* Small, dependency-free UI helpers. */

import { iconSvg } from "./icons.js";

const LEGACY_ICON_MAP = {
    "♡": "bookmark",
    "✎": "highlighter",
    "▧": "notebook",
    "◷": "history",
    "✧": "sparkles",
    "✦": "sunrise",
    "▤": "bookOpen",
    "!": "alertCircle",
};

function renderEmptyIcon(icon) {
    if (!icon) {
        return iconSvg("sparkles", { size: 24 });
    }
    const mapped = LEGACY_ICON_MAP[icon] || icon;
    if (/^[a-z][a-zA-Z]+$/.test(mapped)) {
        return iconSvg(mapped, { size: 24 });
    }
    return escapeHtml(icon);
}

export function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

export function parseApiDate(value) {
    if (!value) {
        return null;
    }

    let normalized = String(value).trim().replace(" ", "T");

    if (!/(?:z|[+-]\d{2}:?\d{2})$/i.test(normalized)) {
        normalized += "Z";
    }

    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDate(value) {
    const date = parseApiDate(value);

    if (!date) {
        return "";
    }

    return date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
    });
}

export function formatDateTime(value) {
    const date = parseApiDate(value);

    if (!date) {
        return "";
    }

    return date.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
    });
}

export function formatRelative(value) {
    const date = parseApiDate(value);

    if (!date) {
        return "";
    }

    const diff = Date.now() - date.getTime();

    if (diff < 45_000) {
        return "just now";
    }

    if (diff < 3_600_000) {
        return `${Math.max(1, Math.round(diff / 60_000))}m ago`;
    }

    if (diff < 86_400_000) {
        return `${Math.round(diff / 3_600_000)}h ago`;
    }

    if (diff < 604_800_000) {
        return `${Math.round(diff / 86_400_000)}d ago`;
    }

    return formatDate(value);
}

/* -------------------------------------------------------------------------
 * Safe, lightweight formatting for AI replies.
 * Everything is escaped first, so no model output can become markup.
 * ---------------------------------------------------------------------- */

function inlineFormat(text) {
    return text
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
        .replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<em>$2</em>");
}

export function renderMessage(text) {
    const source = escapeHtml(text).replace(/\r\n/g, "\n").trim();

    if (!source) {
        return "";
    }

    return source
        .split(/\n{2,}/)
        .map((block) => {
            const lines = block.split("\n");
            const first = lines[0].trim();

            if (lines.length === 1 && /^#{1,4}\s+/.test(first)) {
                return `<h4>${inlineFormat(first.replace(/^#{1,4}\s+/, ""))}</h4>`;
            }

            if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
                return `<ul>${lines
                    .map((line) => `<li>${inlineFormat(line.replace(/^\s*[-*•]\s+/, ""))}</li>`)
                    .join("")}</ul>`;
            }

            if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) {
                return `<ol>${lines
                    .map((line) => `<li>${inlineFormat(line.replace(/^\s*\d+[.)]\s+/, ""))}</li>`)
                    .join("")}</ol>`;
            }

            if (lines.every((line) => /^\s*&gt;\s?/.test(line))) {
                return `<blockquote>${lines
                    .map((line) => inlineFormat(line.replace(/^\s*&gt;\s?/, "")))
                    .join("<br>")}</blockquote>`;
            }

            return `<p>${lines.map(inlineFormat).join("<br>")}</p>`;
        })
        .join("");
}

/* -------------------------------------------------------------------------
 * Toast
 * ---------------------------------------------------------------------- */

let toastTimer = 0;

export function toast(message, type = "info", { duration = 4200 } = {}) {
    const element = document.getElementById("toast");

    if (!element) {
        return;
    }

    window.clearTimeout(toastTimer);

    element.textContent = message;
    element.className = `toast is-visible toast-${type}`;

    toastTimer = window.setTimeout(() => {
        element.classList.remove("is-visible");
    }, duration);
}

export function dismissToast(expectedMessage = null) {
    const element = document.getElementById("toast");

    if (!element) {
        return;
    }

    if (expectedMessage && element.textContent !== expectedMessage) {
        return;
    }

    window.clearTimeout(toastTimer);
    element.classList.remove("is-visible");
}

/* -------------------------------------------------------------------------
 * Dialogs
 * ---------------------------------------------------------------------- */

export function openDialog(dialog) {
    const element = typeof dialog === "string" ? document.getElementById(dialog) : dialog;

    if (!element) {
        return null;
    }

    if (element.open) {
        element.close();
    }

    element.showModal();
    return element;
}

export function closeDialog(dialog) {
    const element = typeof dialog === "string" ? document.getElementById(dialog) : dialog;

    if (element?.open) {
        element.close();
    }
}

export function confirmDialog({
    title = "Delete this item?",
    message = "This cannot be undone.",
    confirmLabel = "Delete",
    danger = true,
} = {}) {
    const dialog = document.getElementById("confirm-dialog");

    if (!dialog) {
        return Promise.resolve(false);
    }

    document.getElementById("confirm-title").textContent = title;
    document.getElementById("confirm-message").textContent = message;

    const confirmButton = document.getElementById("confirm-ok");
    confirmButton.textContent = confirmLabel;
    confirmButton.className = danger ? "button button-danger" : "button button-primary";

    if (dialog.open) {
        dialog.returnValue = "";
        dialog.close();
    }

    return new Promise((resolve) => {
        dialog.addEventListener(
            "close",
            () => resolve(dialog.returnValue === "confirm"),
            { once: true },
        );

        dialog.returnValue = "";
        dialog.showModal();
    });
}

export function setFormError(element, message) {
    if (!element) {
        return;
    }

    element.textContent = message || "";
    element.hidden = !message;
}

export function setBusy(button, busy, busyLabel = "Working…") {
    if (!button) {
        return;
    }

    if (busy) {
        if (!button.dataset.originalHtml) {
            button.dataset.originalHtml = button.innerHTML;
        }

        button.disabled = true;
        button.dataset.busy = "true";
        button.textContent = busyLabel;
    } else {
        button.disabled = false;
        delete button.dataset.busy;

        if (button.dataset.originalHtml) {
            button.innerHTML = button.dataset.originalHtml;
            delete button.dataset.originalHtml;
        }
    }
}

export function emptyState({ icon = "sparkles", title, message, action = "" }) {
    return `
        <div class="empty-state">
            <div class="empty-icon" aria-hidden="true">${renderEmptyIcon(icon)}</div>
            <h3>${escapeHtml(title)}</h3>
            <p>${escapeHtml(message)}</p>
            ${action}
        </div>
    `;
}

export function loadingView(label = "Loading…") {
    return `
        <div class="view-loading" role="status">
            <span class="spinner" aria-hidden="true"></span>
            <span>${escapeHtml(label)}</span>
        </div>
    `;
}

export function errorView(message, action = "") {
    return `
        <div class="empty-state error-state">
            <div class="empty-icon" aria-hidden="true">${iconSvg("alertCircle", { size: 24 })}</div>
            <h3>Something went wrong</h3>
            <p>${escapeHtml(message)}</p>
            ${action}
        </div>
    `;
}

export const HIGHLIGHT_COLORS = ["sage", "yellow", "green", "blue", "pink", "purple"];

export function safeHighlightColor(value) {
    return HIGHLIGHT_COLORS.includes(value) ? value : "sage";
}

export function debounce(callback, delay = 300) {
    let timer = 0;

    return (...args) => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => callback(...args), delay);
    };
}
