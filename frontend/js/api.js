/*
 * Thin client for the Sheep's API.
 *
 * All requests send the HttpOnly guest-session cookie. When a session has
 * expired the request is retried once after a fresh guest session is created.
 *
 * Integrates with connectivity.js to avoid wasted requests while offline and
 * to classify device offline, timeout, CORS, network, server, and client errors
 * accurately.
 */

import {
    isDeviceOffline,
    reportApiFailure,
    reportApiSuccess,
} from "./connectivity.js";
import {
    clearPendingPreferences,
    readPendingPreferences,
    writePendingPreferences,
} from "./storage.js";

const PRODUCTION_API_BASE = "https://bible-ai-companion.onrender.com";
const STATIC_FRONTEND_HOSTS = new Set(["sheeps-companion.onrender.com"]);

export function isNativeCapacitor() {
    return Boolean(typeof window !== "undefined" && window.Capacitor?.isNativePlatform?.());
}

function isValidProductionApiBase(urlString) {
    if (!urlString) {
        return false;
    }

    try {
        const parsed = new URL(urlString);
        if (parsed.protocol !== "https:") {
            return false;
        }
        const host = parsed.hostname.toLowerCase();
        if (host === "localhost" || host === "127.0.0.1" || STATIC_FRONTEND_HOSTS.has(host)) {
            return false;
        }
        return true;
    } catch (error) {
        return false;
    }
}

function resolveApiBase() {
    const metaBase = document.querySelector('meta[name="api-base"]');
    const configured = (metaBase?.content || "").trim().replace(/\/+$/, "");

    // On Capacitor Android, always use the production Render backend origin —
    // never localhost, empty relative paths, or the static frontend website.
    if (isNativeCapacitor()) {
        return isValidProductionApiBase(configured) ? configured : PRODUCTION_API_BASE;
    }

    const { hostname, origin, protocol } = window.location;

    if (
        protocol === "http:"
        && (hostname === "localhost" || hostname === "127.0.0.1")
    ) {
        return "";
    }

    if (configured) {
        return configured;
    }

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
const CONNECT_TIMEOUT_MS = 10_000;
const NATIVE_HEALTH_TIMEOUT_MS = 25_000;
const NATIVE_SESSION_TIMEOUT_MS = 20_000;
const CORS_PROBE_TIMEOUT_MS = 4_000;
const WAKE_RETRY_DELAYS_MS = [3_000, 4_000, 5_000, 6_000];

function isCrossOriginApi() {
    if (!API_BASE || typeof window === "undefined") {
        return false;
    }

    try {
        return new URL(API_BASE, window.location.href).origin !== window.location.origin;
    } catch (error) {
        return false;
    }
}

/*
 * Fetch with a hard timeout that also works when the native HTTP layer ignores
 * AbortSignal (Capacitor's patched fetch on Android). Caller cancellation is
 * forwarded to the underlying fetch when possible.
 */
function fetchWithTimeout(url, options = {}) {
    const { signal, timeoutMs = REQUEST_TIMEOUT_MS, ...init } = options;
    const controller = new AbortController();
    let settled = false;
    let timer = null;

    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", handleCallerAbort);
        };

        const finish = (callback, value) => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            callback(value);
        };

        const abortWith = (message, { isTimeout = false } = {}) => {
            controller.abort();
            finish(
                reject,
                Object.assign(new Error(message), {
                    name: "AbortError",
                    isTimeout,
                }),
            );
        };

        function handleCallerAbort() {
            abortWith("Request cancelled.");
        }

        if (signal?.aborted) {
            abortWith("Request cancelled.");
            return;
        }

        signal?.addEventListener("abort", handleCallerAbort, { once: true });
        timer = setTimeout(
            () => abortWith("Request timed out.", { isTimeout: true }),
            timeoutMs,
        );

        fetch(url, { ...init, signal: controller.signal }).then(
            (response) => finish(resolve, response),
            (error) => finish(reject, error),
        );
    });
}

export class ApiError extends Error {
    constructor(
        message,
        {
            status = 0,
            kind = "network",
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
        this.kind = kind;
        this.retryAfter = retryAfter;
        this.code = code;
        this.retryable = retryable;
        this.userMessageId = userMessageId;
        this.conversationId = conversationId;
    }
}

function classifyHttpStatus(status) {
    if (status === 401) {
        return "auth";
    }
    if (status === 429) {
        return "rate_limit";
    }
    if (status >= 500) {
        return "server";
    }
    return "client";
}

/*
 * In web browsers, a CORS-blocked cross-origin fetch throws the same TypeError
 * as a dropped connection. A lightweight no-cors probe to /api/health succeeds
 * with an opaque response if the server is reachable, proving the failure was
 * CORS rather than a network outage.
 */
async function probeForCorsBlock() {
    if (isNativeCapacitor() || !isCrossOriginApi() || isDeviceOffline()) {
        return false;
    }

    try {
        const probe = await fetchWithTimeout(`${API_BASE}/api/health`, {
            method: "GET",
            mode: "no-cors",
            cache: "no-store",
            timeoutMs: CORS_PROBE_TIMEOUT_MS,
        });
        return probe?.type === "opaque" || Boolean(probe?.ok);
    } catch (error) {
        return false;
    }
}

async function classifyFetchException(error, { signal, checkCors = true } = {}) {
    if (signal?.aborted || (error?.name === "AbortError" && !error?.isTimeout)) {
        return new ApiError("Request cancelled.", {
            status: 0,
            kind: "aborted",
        });
    }

    const rawMessage = String(error?.message || "").toLowerCase();

    if (
        error?.isTimeout
        || error?.name === "TimeoutError"
        || rawMessage.includes("timeout")
        || rawMessage.includes("timed out")
    ) {
        return new ApiError(
            "The server took too long to respond. Please try again.",
            { status: 0, kind: "timeout", retryable: true },
        );
    }

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return new ApiError(
            "You're currently offline. Connect to the internet and try again.",
            { status: 0, kind: "offline", retryable: true },
        );
    }

    if (checkCors && await probeForCorsBlock()) {
        return new ApiError(
            "Unable to complete the request due to a server access policy (CORS).",
            { status: 0, kind: "cors", retryable: false },
        );
    }

    return new ApiError(
        "Sheep's server is temporarily unreachable. Please try again in a moment.",
        { status: 0, kind: "network", retryable: true },
    );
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
            message = "The service is temporarily unavailable. Please try again in a moment.";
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
let wakePromise = null;

function nativeHttpGet(url, { headers = {}, signal, timeoutMs = NATIVE_HEALTH_TIMEOUT_MS } = {}) {
    const plugin = typeof window !== "undefined"
        ? window.Capacitor?.Plugins?.CapacitorHttp
        : null;

    if (!plugin || typeof plugin.get !== "function") {
        return null;
    }

    let settled = false;
    let timer = null;

    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", handleAbort);
        };

        const finish = (callback, value) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            callback(value);
        };

        function handleAbort() {
            finish(
                reject,
                Object.assign(new Error("Request cancelled."), {
                    name: "AbortError",
                    isTimeout: false,
                }),
            );
        }

        if (signal?.aborted) {
            handleAbort();
            return;
        }

        signal?.addEventListener("abort", handleAbort, { once: true });
        timer = setTimeout(() => {
            finish(
                reject,
                Object.assign(new Error("Request timed out."), {
                    name: "AbortError",
                    isTimeout: true,
                }),
            );
        }, timeoutMs + 2_000);

        plugin.get({
            url,
            headers,
            connectTimeout: Math.min(timeoutMs, 15_000),
            readTimeout: timeoutMs,
        }).then(
            (res) => finish(resolve, res),
            (err) => finish(reject, err),
        );
    });
}

function waitWithSignal(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new ApiError("Request cancelled.", { status: 0, kind: "aborted" }));
            return;
        }

        const onAbort = () => {
            clearTimeout(timer);
            reject(new ApiError("Request cancelled.", { status: 0, kind: "aborted" }));
        };

        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function probeHealth({
    signal,
    timeoutMs = isNativeCapacitor() ? NATIVE_HEALTH_TIMEOUT_MS : CONNECT_TIMEOUT_MS,
    reportFailure = true,
} = {}) {
    if (isDeviceOffline()) {
        const offlineError = new ApiError(
            "You're currently offline.",
            { status: 0, kind: "offline", retryable: true },
        );
        if (reportFailure) {
            reportApiFailure(offlineError, { critical: true });
        }
        throw offlineError;
    }

    const url = `${API_BASE}/api/health`;
    const headers = {
        Accept: "application/json",
        "Cache-Control": "no-cache",
    };

    // On Capacitor Android, use CapacitorHttp.get directly so cold-start
    // health checks run on the native background pool with explicit timeouts
    // rather than blocking WebView's asset interceptor thread.
    if (isNativeCapacitor()) {
        const nativeCall = nativeHttpGet(url, { headers, signal, timeoutMs });
        if (nativeCall) {
            let nativeRes;
            try {
                nativeRes = await nativeCall;
            } catch (error) {
                const apiError = await classifyFetchException(error, {
                    signal,
                    checkCors: false,
                });
                if (reportFailure && apiError.kind !== "aborted") {
                    reportApiFailure(apiError, { critical: true });
                }
                throw apiError;
            }

            const status = Number(nativeRes?.status) || 0;
            if (status >= 200 && status < 300) {
                reportApiSuccess();
                if (typeof nativeRes.data === "string") {
                    try {
                        return JSON.parse(nativeRes.data);
                    } catch (error) {
                        return { status: "healthy" };
                    }
                }
                return nativeRes.data || { status: "healthy" };
            }

            const kind = status ? classifyHttpStatus(status) : "network";
            const apiError = new ApiError(
                status >= 500
                    ? "Sheep's server is starting up. Please wait a moment."
                    : `Health check failed (${status || "network"}).`,
                {
                    status,
                    kind,
                    retryable: status === 0 || status >= 500,
                },
            );
            if (reportFailure && (status === 0 || status >= 500)) {
                reportApiFailure(apiError, { critical: true });
            }
            throw apiError;
        }
    }

    let response;

    try {
        response = await fetchWithTimeout(url, {
            method: "GET",
            headers,
            cache: "no-store",
            signal,
            timeoutMs,
        });
    } catch (error) {
        const apiError = await classifyFetchException(error, { signal });
        if (reportFailure && apiError.kind !== "aborted") {
            reportApiFailure(apiError, { critical: true });
        }
        throw apiError;
    }

    if (!response.ok) {
        const parsed = await readError(response);
        const apiError = new ApiError(parsed.message, {
            status: response.status,
            kind: classifyHttpStatus(response.status),
            retryable: response.status >= 500,
            ...parsed,
        });
        if (reportFailure && response.status >= 500) {
            reportApiFailure(apiError, { critical: true });
        }
        throw apiError;
    }

    reportApiSuccess();
    return response.json();
}

/*
 * Single-flight Render cold-start wake-up sequence for native Android.
 *
 * Sends lightweight GET /api/health requests with generous timeouts and
 * controlled retry intervals so a sleeping Render service wakes cleanly
 * without duplicate or overlapping requests.
 */
export function wakeBackend({ onProgress, signal } = {}) {
    if (wakePromise) {
        return wakePromise;
    }

    const maxAttempts = WAKE_RETRY_DELAYS_MS.length + 1;

    wakePromise = (async () => {
        let lastError = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (signal?.aborted) {
                throw new ApiError("Request cancelled.", { status: 0, kind: "aborted" });
            }

            if (isDeviceOffline()) {
                const offlineError = new ApiError(
                    "You're currently offline.",
                    { status: 0, kind: "offline", retryable: true },
                );
                reportApiFailure(offlineError, { critical: true });
                throw offlineError;
            }

            if (attempt > 1) {
                onProgress?.({ attempt, maxAttempts, waking: true });
            }

            try {
                return await probeHealth({
                    signal,
                    timeoutMs: NATIVE_HEALTH_TIMEOUT_MS,
                    reportFailure: false,
                });
            } catch (error) {
                lastError = error;

                if (error?.kind === "aborted") {
                    throw error;
                }

                if (error?.kind === "offline" || isDeviceOffline()) {
                    reportApiFailure(error, { critical: true });
                    throw error;
                }

                const retryableColdStart = ["timeout", "network", "server"].includes(error?.kind);
                if (!retryableColdStart || attempt >= maxAttempts) {
                    reportApiFailure(error, { critical: true });
                    throw error;
                }

                onProgress?.({ attempt: attempt + 1, maxAttempts, waking: true });
                const delayMs = WAKE_RETRY_DELAYS_MS[attempt - 1] ?? 6_000;
                await waitWithSignal(delayMs, signal);
            }
        }

        if (lastError) {
            reportApiFailure(lastError, { critical: true });
            throw lastError;
        }

        return { status: "healthy" };
    })().finally(() => {
        wakePromise = null;
    });

    return wakePromise;
}

export async function ensureSession({
    force = false,
    timeoutMs = isNativeCapacitor() ? NATIVE_SESSION_TIMEOUT_MS : CONNECT_TIMEOUT_MS,
} = {}) {
    if (isDeviceOffline()) {
        sessionPromise = null;
        const offlineError = new ApiError(
            "You're currently offline. Connect to the internet to sync your library.",
            { status: 0, kind: "offline", retryable: true },
        );
        reportApiFailure(offlineError, { critical: true });
        throw offlineError;
    }

    if (force) {
        sessionPromise = null;
    }

    if (!sessionPromise) {
        sessionPromise = (async () => {
            let response;

            try {
                response = await fetchWithTimeout(`${API_BASE}/api/guest/session`, {
                    method: "POST",
                    credentials: "include",
                    headers: { Accept: "application/json" },
                    timeoutMs,
                });
            } catch (error) {
                const apiError = await classifyFetchException(error);
                reportApiFailure(apiError, { critical: true });
                throw apiError;
            }

            if (!response.ok) {
                const parsed = await readError(response);
                const apiError = new ApiError(parsed.message, {
                    status: response.status,
                    kind: classifyHttpStatus(response.status),
                    ...parsed,
                });
                reportApiFailure(apiError, { critical: true });
                throw apiError;
            }

            reportApiSuccess();
            return response.json();
        })().catch((error) => {
            sessionPromise = null;
            throw error;
        });
    }

    return sessionPromise;
}

async function request(
    path,
    { method = "GET", body, signal, timeoutMs = REQUEST_TIMEOUT_MS } = {},
    retried = false,
) {
    // Avoid firing network requests while the device itself is offline.
    if (isDeviceOffline()) {
        const offlineError = new ApiError(
            "You're currently offline. Connect to the internet and try again.",
            { status: 0, kind: "offline", retryable: true },
        );
        reportApiFailure(offlineError);
        throw offlineError;
    }

    const headers = { Accept: "application/json" };

    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
    }

    let response;

    try {
        response = await fetchWithTimeout(`${API_BASE}${path}`, {
            method,
            headers,
            credentials: "include",
            body: body === undefined ? undefined : JSON.stringify(body),
            signal,
            timeoutMs,
        });
    } catch (error) {
        const apiError = await classifyFetchException(error, { signal });
        if (apiError.kind !== "aborted") {
            reportApiFailure(apiError);
        }
        throw apiError;
    }

    if (response.status === 401 && !retried) {
        await ensureSession({ force: true });
        return request(path, { method, body, signal, timeoutMs }, true);
    }

    if (!response.ok) {
        const parsed = await readError(response);
        const kind = classifyHttpStatus(response.status);
        const apiError = new ApiError(parsed.message, {
            status: response.status,
            kind,
            retryAfter: Number.parseInt(response.headers.get("Retry-After") || "0", 10) || 0,
            ...parsed,
        });

        // Client responses (400/404/422/429) confirm the backend IS reachable.
        if (response.status < 500 && response.status !== 401) {
            reportApiSuccess();
        } else if (response.status === 401) {
            reportApiFailure(apiError, { critical: path.startsWith("/api/guest/") });
        } else if (response.status === 502 || response.status === 504) {
            reportApiFailure(apiError, { critical: true });
        }

        throw apiError;
    }

    reportApiSuccess();

    if (response.status === 204) {
        return null;
    }

    const text = await response.text();
    return text ? JSON.parse(text) : null;
}

export const api = {
    ensureSession,
    probeHealth,
    wakeBackend,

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
    light: "#F6F5F0",
    dark: "#101614",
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
    const data = await api.get("/api/guest/preferences/", {
        timeoutMs: CONNECT_TIMEOUT_MS,
    });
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
 *
 * When offline, changes are queued locally and flushed once connectivity
 * returns instead of failing noisily.
 */
export function savePreferences(patch) {
    if (isDeviceOffline()) {
        writePendingPreferences(patch);
        return Promise.resolve(preferences);
    }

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

                    try {
                        const data = await api.patch("/api/guest/preferences/", body);
                        preferences = data.preferences;
                        clearPendingPreferences();

                        // Only repaint once no newer local change is queued,
                        // so a slower response cannot undo a newer toggle.
                        if (!Object.keys(pendingPreferences).length) {
                            applyPreferences(preferences);
                        }
                    } catch (error) {
                        if (["offline", "network", "timeout"].includes(error?.kind)) {
                            writePendingPreferences(body);
                            return preferences;
                        }
                        throw error;
                    }
                }

                return preferences;
            } finally {
                flushingPreferences = false;
            }
        });

    return preferenceChain;
}

export async function flushPendingPreferences() {
    const queued = readPendingPreferences();
    if (!queued || !Object.keys(queued).length || isDeviceOffline()) {
        return preferences;
    }

    try {
        const result = await savePreferences(queued);
        clearPendingPreferences();
        return result;
    } catch (error) {
        return preferences;
    }
}
