/*
 * Central connectivity state manager for Sheep's.
 *
 * Separates actual device internet connectivity (navigator.onLine / OS events)
 * from backend reachability (server errors, timeouts, CORS blocks, unreachable
 * API host) and coordinates controlled backoff retries when the backend is
 * temporarily unavailable.
 */

const RETRY_DELAYS_MS = [10_000, 20_000, 40_000, 60_000];

const state = {
    // "online" | "offline" | "api-unavailable" | "session-blocked"
    status: (typeof navigator !== "undefined" && navigator.onLine === false)
        ? "offline"
        : "online",
    // "none" | "device-offline" | "timeout" | "server-error" | "cors" | "network-error" | "cookies-blocked"
    reason: (typeof navigator !== "undefined" && navigator.onLine === false)
        ? "device-offline"
        : "none",
    sessionReady: false,
    checking: false,
    waking: false,
    retryCount: 0,
    lastCheckedAt: 0,
    lastRecoveredAt: 0,
};

let probeHandler = null;
let retryTimer = null;
let inFlightProbe = null;
let initialized = false;

function isNavigatorOffline() {
    return typeof navigator !== "undefined" && navigator.onLine === false;
}

function isDocumentHidden() {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function snapshot(extra = {}) {
    return {
        status: state.status,
        reason: state.reason,
        sessionReady: state.sessionReady,
        checking: state.checking,
        waking: state.waking,
        retryCount: state.retryCount,
        isOffline: state.status === "offline",
        isApiUnavailable: state.status === "api-unavailable",
        isSessionBlocked: state.status === "session-blocked",
        isOnline: state.status === "online",
        isWaking: state.waking,
        canUseApi: state.status === "online" && state.sessionReady,
        ...extra,
    };
}

function emit(detail = {}) {
    if (typeof document === "undefined") {
        return;
    }

    document.dispatchEvent(
        new CustomEvent("sheeps:connectivity", {
            detail: snapshot(detail),
        }),
    );
}

function clearRetryTimer() {
    if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
}

function scheduleRetry() {
    clearRetryTimer();

    // Never schedule network polls while the device itself is offline, hidden, checking, or actively waking.
    if (
        state.status !== "api-unavailable"
        || state.checking
        || state.waking
        || isNavigatorOffline()
        || isDocumentHidden()
    ) {
        return;
    }

    const index = Math.min(state.retryCount, RETRY_DELAYS_MS.length - 1);
    const delay = RETRY_DELAYS_MS[index];

    retryTimer = setTimeout(() => {
        retryTimer = null;
        if (state.status === "api-unavailable" && !isNavigatorOffline() && !isDocumentHidden()) {
            checkConnectivity({ source: "backoff" });
        }
    }, delay);
}

export function getConnectivity() {
    return snapshot();
}

export function isDeviceOffline() {
    if (isNavigatorOffline()) {
        if (state.status !== "offline") {
            setDeviceOffline();
        }
        return true;
    }

    return state.status === "offline";
}

export function canUseApi() {
    return !isDeviceOffline() && state.status === "online" && state.sessionReady;
}

export function isBackendReachable() {
    return !isDeviceOffline() && state.status === "online";
}

export function setSessionReady(ready) {
    const nextReady = Boolean(ready);
    const previousCanUse = state.status === "online" && state.sessionReady;

    if (nextReady && isNavigatorOffline()) {
        return;
    }

    state.sessionReady = nextReady;

    if (nextReady) {
        state.waking = false;
    }

    if (nextReady && state.status !== "online") {
        state.status = "online";
        state.reason = "none";
        state.retryCount = 0;
        clearRetryTimer();
    }

    const nextCanUse = state.status === "online" && state.sessionReady;
    const recovered = !previousCanUse && nextCanUse;

    if (recovered) {
        state.lastRecoveredAt = Date.now();
    }

    emit({ recovered });
}

export function setWaking(waking) {
    const nextWaking = Boolean(waking) && !isNavigatorOffline();
    if (state.waking === nextWaking) {
        return;
    }

    state.waking = nextWaking;
    if (nextWaking) {
        clearRetryTimer();
    }
    emit({ recovered: false });
}

export function setDeviceOffline() {
    const changed = state.status !== "offline" || state.reason !== "device-offline" || state.waking;
    clearRetryTimer();
    state.status = "offline";
    state.reason = "device-offline";
    state.checking = false;
    state.waking = false;
    state.retryCount = 0;

    if (changed) {
        emit({ recovered: false });
    }
}

export function reportApiSuccess() {
    const wasUnavailable = state.status !== "online" || state.waking;
    clearRetryTimer();
    state.status = "online";
    state.reason = "none";
    state.waking = false;
    state.retryCount = 0;
    state.lastCheckedAt = Date.now();

    if (wasUnavailable) {
        state.lastRecoveredAt = Date.now();
        emit({ recovered: true });
    }
}

/*
 * Report a connectivity-relevant API failure.
 *
 * Non-connectivity failures (400, 404, 422, 429, caller abort) are ignored
 * here so normal application errors never flip the app into an offline state.
 */
export function reportApiFailure(error, { critical = false } = {}) {
    if (!error) {
        return;
    }

    const kind = error.kind || "";

    if (kind === "aborted" || kind === "client" || kind === "rate_limit") {
        return;
    }

    if (kind === "offline" || isNavigatorOffline()) {
        setDeviceOffline();
        return;
    }

    if (kind === "auth" && critical) {
        const changed = state.status !== "session-blocked";
        clearRetryTimer();
        state.status = "session-blocked";
        state.reason = "cookies-blocked";
        state.sessionReady = false;
        if (changed) {
            emit({ recovered: false });
        }
        return;
    }

    // For non-critical endpoints (like AI generation returning 503 when an
    // upstream AI key is busy), do not classify the entire backend as down.
    if (kind === "server" && !critical) {
        return;
    }

    let nextReason = "network-error";
    if (kind === "timeout") {
        nextReason = "timeout";
    } else if (kind === "cors") {
        nextReason = "cors";
    } else if (kind === "server") {
        nextReason = "server-error";
    }

    const changed = state.status !== "api-unavailable" || state.reason !== nextReason;
    state.status = "api-unavailable";
    state.reason = nextReason;
    state.lastCheckedAt = Date.now();

    if (changed) {
        emit({ recovered: false });
    }

    scheduleRetry();
}

export function registerConnectivityProbe(handler) {
    probeHandler = typeof handler === "function" ? handler : null;
}

export async function checkConnectivity({ source = "manual", force = false } = {}) {
    if (isNavigatorOffline()) {
        setDeviceOffline();
        return snapshot();
    }

    if (inFlightProbe) {
        return inFlightProbe;
    }

    // Avoid redundant checks if we already have an active healthy session
    // unless the caller explicitly forced a recheck.
    if (!force && state.status === "online" && state.sessionReady) {
        return snapshot();
    }

    if (!probeHandler) {
        if (state.status === "offline" && !isNavigatorOffline()) {
            state.status = "online";
            state.reason = "none";
            emit({ recovered: state.sessionReady });
        }
        return snapshot();
    }

    clearRetryTimer();
    state.checking = true;
    emit({ recovered: false, source });

    inFlightProbe = (async () => {
        try {
            const ok = await probeHandler({ source });
            state.lastCheckedAt = Date.now();

            if (ok) {
                const wasDown = state.status !== "online" || !state.sessionReady;
                state.status = "online";
                state.reason = "none";
                state.sessionReady = true;
                state.retryCount = 0;
                state.checking = false;
                if (wasDown) {
                    state.lastRecoveredAt = Date.now();
                }
                emit({ recovered: wasDown, source });
                return snapshot();
            }

            state.checking = false;
            if (!isNavigatorOffline() && state.status === "api-unavailable") {
                state.retryCount += 1;
                scheduleRetry();
            }
            emit({ recovered: false, source });
            return snapshot();
        } catch (error) {
            state.checking = false;
            state.lastCheckedAt = Date.now();

            if (isNavigatorOffline() || error?.kind === "offline") {
                setDeviceOffline();
            } else {
                state.retryCount += 1;
                reportApiFailure(error, { critical: true });
            }

            return snapshot();
        } finally {
            inFlightProbe = null;
        }
    })();

    return inFlightProbe;
}

export function initConnectivityMonitor() {
    if (initialized || typeof window === "undefined") {
        return;
    }

    initialized = true;

    if (isNavigatorOffline()) {
        state.status = "offline";
        state.reason = "device-offline";
    }

    window.addEventListener("offline", () => {
        setDeviceOffline();
    });

    window.addEventListener("online", () => {
        // Transition out of hard device-offline and verify backend reachability.
        state.retryCount = 0;
        if (state.status === "offline") {
            state.status = "api-unavailable";
            state.reason = "none";
            emit({ recovered: false, source: "online-event" });
        }
        checkConnectivity({ source: "online-event", force: true });
    });

    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
            clearRetryTimer();
            return;
        }

        if (isNavigatorOffline()) {
            setDeviceOffline();
            return;
        }

        if (state.status !== "online" || !state.sessionReady) {
            state.retryCount = 0;
            checkConnectivity({ source: "visibility" });
        }
    });
}

export function subscribeConnectivity(listener) {
    if (typeof document === "undefined" || typeof listener !== "function") {
        return () => {};
    }

    const wrapped = (event) => listener(event.detail || snapshot());
    document.addEventListener("sheeps:connectivity", wrapped);
    return () => document.removeEventListener("sheeps:connectivity", wrapped);
}

/* Exposed for automated tests to reset module state cleanly. */
export function _resetConnectivityForTests({ online = true, sessionReady = false } = {}) {
    clearRetryTimer();
    inFlightProbe = null;
    state.status = online ? "online" : "offline";
    state.reason = online ? "none" : "device-offline";
    state.sessionReady = Boolean(sessionReady);
    state.checking = false;
    state.waking = false;
    state.retryCount = 0;
    state.lastCheckedAt = 0;
    state.lastRecoveredAt = 0;
}
