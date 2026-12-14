/*
 * Thin client for the Sheep's API.
 *
 * All requests send the HttpOnly guest-session cookie. When a session has
 * expired the request is retried once after a fresh guest session is created.
 */

const PRODUCTION_API_BASE = "https://bible-ai-companion.onrender.com";

function resolveApiBase() {
    const metaBase = document.querySelector('meta[name="api-base"]');
    const configured = (metaBase?.content || "").trim().replace(/\/+$/, "");

    if (configured) {
        return configured;
    }

    const { hostname, origin } = window.location;

    if (
        !hostname
        || hostname === "localhost"
        || hostname === "127.0.0.1"
        || origin === PRODUCTION_API_BASE
    ) {
        return "";
    }

    return PRODUCTION_API_BASE;
}

export const API_BASE = resolveApiBase();

const REQUEST_TIMEOUT_MS = 60_000;

export class ApiError extends Error {
    constructor(
        message,
        {
            status = 0,
            retryAfter = 0,
            code = "",
            retryable = false,
            userMessageId = null,
            conversationId = null,
        } = {},
    ) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.retryAfter = retryAfter;
        this.code = code;
        this.retryable = retryable;
        this.userMessageId = userMessageId;
        this.conversationId = conversationId;
    }
}

async function readError(response) {
    let rawDetail = "";

    try {
        const body = await response.json();
        rawDetail = body?.detail ?? "";
    } catch (error) {
        rawDetail = "";
    }

    let message = "";
    let code = "";
    let retryable = false;
    let userMessageId = null;
    let conversationId = null;

    if (Array.isArray(rawDetail)) {
        message = rawDetail
            .map((item) => item?.msg || item?.message || "")
            .filter(Boolean)
            .join(" ");
    } else if (rawDetail && typeof rawDetail === "object") {
        message = typeof rawDetail.message === "string" ? rawDetail.message : "";
        code = typeof rawDetail.code === "string" ? rawDetail.code : "";
        retryable = Boolean(rawDetail.retryable);
        userMessageId = Number(rawDetail.user_message_id) || null;
        conversationId = Number(rawDetail.conversation_id) || null;
    } else if (typeof rawDetail === "string") {
        message = rawDetail;
    }

    if (!message) {
        if (response.status === 401) {
            message = "Your guest session has expired. Please refresh the page.";
        } else if (response.status === 404) {
            message = "The requested item could not be found.";
        } else if (response.status === 429) {
            message = "Too many requests. Please wait a moment and try again.";
        } else if (response.status === 503) {
            message = "The AI service is temporarily unavailable. Please try again in a moment.";
        } else if (response.status >= 500) {
            message = "The server had a problem. Please try again.";
        } else {
            message = `Request failed (${response.status}).`;
        }
    }

    return {
        message,
        code,
        retryable,
        userMessageId,
        conversationId,
    };
}

let sessionPromise = null;

export async function ensureSession({ force = false } = {}) {
    if (force) {
        sessionPromise = null;
    }

    if (!sessionPromise) {
        sessionPromise = (async () => {
            const timeout = new AbortController();
            const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);

            let response;

            try {
                response = await fetch(`${API_BASE}/api/guest/session`, {
                    method: "POST",
                    credentials: "include",
                    headers: { Accept: "application/json" },
                    signal: timeout.signal,
                });
            } catch (error) {
                if (error.name === "AbortError") {
                    throw new ApiError(
                        "The server took too long to respond. Please try again.",
                        { status: 0 },
                    );
                }

                throw new ApiError(
                    "Unable to reach the server. Check that the backend is running.",
                    { status: 0 },
                );
            } finally {
                clearTimeout(timer);
            }

            if (!response.ok) {
                const parsed = await readError(response);
                throw new ApiError(parsed.message, {
                    status: response.status,
                    ...parsed,
                });
            }

            return response.json();
        })().catch((error) => {
            sessionPromise = null;
            throw error;
        });
    }

    return sessionPromise;
}

async function request(path, { method = "GET", body, signal } = {}, retried = false) {
    const headers = { Accept: "application/json" };

    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
    }

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);

    if (signal) {
        if (signal.aborted) {
            timeout.abort();
        } else {
            signal.addEventListener("abort", () => timeout.abort(), { once: true });
        }
    }

    let response;

    try {
        response = await fetch(`${API_BASE}${path}`, {
            method,
            headers,
            credentials: "include",
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: timeout.signal,
        });
    } catch (error) {
        if (error.name === "AbortError") {
            const abortedByCaller = signal?.aborted;
            throw new ApiError(
                abortedByCaller
                    ? "Request cancelled."
                    : "The server took too long to respond. Please try again.",
                { status: 0 },
            );
        }

        throw new ApiError(
            "Unable to reach the server. Check that the backend is running.",
            { status: 0 },
        );
    } finally {
        clearTimeout(timer);
    }

    if (response.status === 401 && !retried) {
        await ensureSession({ force: true });
        return request(path, { method, body, signal }, true);
    }

    if (!response.ok) {
        const parsed = await readError(response);
        throw new ApiError(parsed.message, {
            status: response.status,
            retryAfter: Number.parseInt(response.headers.get("Retry-After") || "0", 10) || 0,
            ...parsed,
        });
    }

    if (response.status === 204) {
        return null;
    }

    const text = await response.text();
    return text ? JSON.parse(text) : null;
}

export const api = {
    ensureSession,

    get(path, options = {}) {
        return request(path, { ...options, method: "GET" });
    },

    post(path, body, options = {}) {
        return request(path, { ...options, method: "POST", body });
    },

    put(path, body, options = {}) {
        return request(path, { ...options, method: "PUT", body });
    },

    patch(path, body, options = {}) {
        return request(path, { ...options, method: "PATCH", body });
    },

    del(path, options = {}) {
        return request(path, { ...options, method: "DELETE" });
    },
};

/* -------------------------------------------------------------------------
 * Preferences
 * ---------------------------------------------------------------------- */

const THEME_COLORS = {
    light: "#F6F7F3",
    dark: "#121817",
};

let preferences = null;

function remember(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch (error) {
        /* Storage can be unavailable; the UI still works for this visit. */
    }
}

export function applyPreferences(next) {
    if (!next) {
        return;
    }

    const theme = next.theme === "dark" ? "dark" : "light";
    const fontSize = ["small", "medium", "large"].includes(next.font_size)
        ? next.font_size
        : "medium";

    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.fontSize = fontSize;

    const themeColor = document.querySelector('meta[name="theme-color"]');

    if (themeColor) {
        themeColor.setAttribute("content", THEME_COLORS[theme]);
    }

    remember("sheeps.theme", theme);
    remember("sheeps.fontSize", fontSize);

    document.dispatchEvent(
        new CustomEvent("sheeps:preferences", { detail: next }),
    );
}

export function getPreferences() {
    return preferences;
}

export async function loadPreferences() {
    const data = await api.get("/api/guest/preferences/");
    preferences = data.preferences;
    applyPreferences(preferences);
    return preferences;
}

let preferenceChain = Promise.resolve();
let pendingPreferences = {};
let flushingPreferences = false;

/*
 * Serialize writes: fast theme/size toggles used to fire overlapping PATCHes,
 * which could interleave and briefly restore older values. Each chunk of
 * pending changes is merged and sent once, in order.
 */
export function savePreferences(patch) {
    Object.assign(pendingPreferences, patch);

    preferenceChain = preferenceChain
        .catch(() => {
            /* A failed save must not block later changes. */
        })
        .then(async () => {
            if (flushingPreferences) {
                return preferences;
            }

            flushingPreferences = true;

            try {
                while (Object.keys(pendingPreferences).length) {
                    const body = pendingPreferences;
                    pendingPreferences = {};

                    const data = await api.patch("/api/guest/preferences/", body);
                    preferences = data.preferences;

                    // Only repaint once no newer local change is queued,
                    // so a slower response cannot undo a newer toggle.
                    if (!Object.keys(pendingPreferences).length) {
                        applyPreferences(preferences);
                    }
                }

                return preferences;
            } finally {
                flushingPreferences = false;
            }
        });

    return preferenceChain;
}
