/* Sheep's single-page app: shell, routing and shared chrome. */

import {
    api,
    applyPreferences,
    getPreferences,
    loadPreferences,
    savePreferences,
} from "./api.js";
import {
    getBooks,
    getSelectedTranslation,
    getTranslations,
} from "./data.js";
import { errorView, loadingView, toast } from "./ui.js";

import renderHome from "./views/home.js";
import renderDevotional from "./views/devotional.js";
import renderReader from "./views/reader.js";
import renderAI from "./views/ai.js";
import {
    renderBookmarks,
    renderHighlights,
    renderHistory,
    renderNotes,
} from "./views/library.js";

const VIEWS = {
    home: renderHome,
    devotional: renderDevotional,
    read: renderReader,
    ai: renderAI,
    bookmarks: renderBookmarks,
    highlights: renderHighlights,
    notes: renderNotes,
    history: renderHistory,
};

const TITLES = {
    home: "Sheep's | Bible Study Companion",
    devotional: "Daily Devotional | Sheep's",
    read: "Read Bible | Sheep's",
    ai: "Companion | Sheep's",
    bookmarks: "Bookmarks | Sheep's",
    highlights: "Highlights | Sheep's",
    notes: "My Notes | Sheep's",
    history: "Reading History | Sheep's",
};

const root = document.documentElement;
const view = document.getElementById("view");
const textSizeDock = document.getElementById("text-size-dock");
const textSizeControl = document.querySelector("[data-text-size-control]");
const textSizeToggle = document.getElementById("font-size-toggle");
const textSizeToggleLabel = document.getElementById("font-size-toggle-label");
const textSizePanel = document.getElementById("font-size-panel");
const mobileNavQuery = window.matchMedia("(max-width: 1180px)");
const mobilePickerQuery = window.matchMedia("(max-width: 768px)");

const FONT_SIZE_SHORT_LABELS = {
    small: "S",
    medium: "M",
    large: "L",
};

function setTextSizePanelOpen(open) {
    if (!textSizePanel || !textSizeToggle) {
        return;
    }

    textSizePanel.hidden = !open;
    textSizeToggle.setAttribute("aria-expanded", String(open));
}

function closeTextSizePanel() {
    setTextSizePanelOpen(false);
}

function parkTextSizeControl() {
    closeTextSizePanel();
    if (textSizeControl && textSizeDock && textSizeControl.parentElement !== textSizeDock) {
        textSizeDock.appendChild(textSizeControl);
    }
}

function mountTextSizeControl(slot) {
    if (!textSizeControl) {
        return;
    }

    closeTextSizePanel();
    if (slot) {
        slot.appendChild(textSizeControl);
        syncShellControls();
    } else {
        parkTextSizeControl();
    }
}

let routeToken = 0;
let currentCleanup = null;
let currentController = null;
let sessionReady = false;
let navOpen = false;
let navReturnFocus = null;

/* -------------------------------------------------------------------------
 * Routing
 * ---------------------------------------------------------------------- */

function parseRoute() {
    const raw = window.location.hash.replace(/^#/, "") || "/home";
    const [pathPart, queryPart] = raw.split("?");
    const segments = pathPart.split("/").filter(Boolean);
    const query = new URLSearchParams(queryPart || "");
    const head = segments[0] || "home";

    return {
        raw,
        query,
        name: VIEWS[head] ? head : "home",
        segments,
    };
}

function navigate(path) {
    const next = path.startsWith("#") ? path : `#/${path.replace(/^\/+/, "")}`;

    if (window.location.hash === next) {
        renderRoute();
        return;
    }

    window.location.hash = next;
}

function updateNavigation(route) {
    const active = route.name;

    document.querySelectorAll("[data-nav]").forEach((link) => {
        const isActive = link.dataset.nav === active;
        link.classList.toggle("is-active", isActive);

        if (isActive) {
            link.setAttribute("aria-current", "page");
        } else {
            link.removeAttribute("aria-current");
        }
    });
}

function documentTitle(route) {
    if (route.name === "read" && route.segments.length >= 3) {
        return `${route.segments[1]} ${route.segments[2]} | Sheep's`;
    }

    if (route.name === "ai" && route.segments[1]) {
        return `Conversation | Sheep's`;
    }

    return TITLES[route.name] || TITLES.home;
}

async function renderRoute() {
    routeToken += 1;
    const token = routeToken;

    if (typeof currentCleanup === "function") {
        currentCleanup();
        currentCleanup = null;
    }

    if (currentController) {
        currentController.abort();
    }

    currentController = new AbortController();
    const { signal } = currentController;

    const route = parseRoute();
    document.body.dataset.view = route.name;
    updateNavigation(route);
    document.title = documentTitle(route);

    view.onclick = null;
    parkTextSizeControl();
    view.innerHTML = loadingView();

    const context = {
        navigate,
        refresh: renderRoute,
        isCurrent: () => token === routeToken,
        signal,
        sessionReady,
        mountTextSizeControl,
        parkTextSizeControl,
        closeTextSizePanel,
    };

    const renderer = VIEWS[route.name] || VIEWS.home;

    try {
        const cleanup = await renderer(view, context, route);

        if (token !== routeToken) {
            if (typeof cleanup === "function") {
                cleanup();
            }
            return;
        }

        currentCleanup = typeof cleanup === "function" ? cleanup : null;
        window.scrollTo(0, 0);
    } catch (error) {
        if (signal.aborted || token !== routeToken) {
            return;
        }

        console.error(error);
        view.innerHTML = errorView(
            error?.message || "Unable to load this page.",
            '<button class="button button-primary" type="button" data-retry>Try again</button>',
        );

        view.querySelector("[data-retry]")?.addEventListener("click", () => renderRoute());
    }
}

/* -------------------------------------------------------------------------
 * Shell controls
 * ---------------------------------------------------------------------- */

const FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    "select:not([disabled])",
    "input:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
].join(",");

function setNavState(open, { focus = false, returnFocus = false } = {}) {
    const sidebar = document.getElementById("sidebar");
    const backdrop = document.getElementById("nav-backdrop");
    const toggle = document.getElementById("menu-toggle");
    const closeButton = document.getElementById("nav-close");

    if (!sidebar || !backdrop || !toggle) {
        return;
    }

    const shouldOpen = mobileNavQuery.matches && Boolean(open);

    if (shouldOpen && !navOpen) {
        navReturnFocus = document.activeElement;
    }

    navOpen = shouldOpen;

    sidebar.classList.toggle("is-open", shouldOpen);
    backdrop.classList.toggle("is-open", shouldOpen);
    document.body.classList.toggle("nav-open", shouldOpen);
    toggle.setAttribute("aria-expanded", String(shouldOpen));

    if (mobileNavQuery.matches) {
        if (shouldOpen) {
            sidebar.removeAttribute("aria-hidden");
            sidebar.setAttribute("role", "dialog");
            sidebar.setAttribute("aria-modal", "true");
            sidebar.inert = false;
        } else {
            sidebar.setAttribute("aria-hidden", "true");
            sidebar.removeAttribute("role");
            sidebar.removeAttribute("aria-modal");
            sidebar.inert = true;
        }
    } else {
        sidebar.removeAttribute("aria-hidden");
        sidebar.removeAttribute("role");
        sidebar.removeAttribute("aria-modal");
        sidebar.inert = false;
    }

    if (shouldOpen && focus) {
        closeButton?.focus();
    } else if (!shouldOpen && returnFocus) {
        const candidate = navReturnFocus;
        const target =
            candidate
            && candidate.isConnected
            && candidate !== document.body
            && !sidebar.contains(candidate)
                ? candidate
                : toggle;
        navReturnFocus = null;
        target?.focus?.();
    }
}

function handleNavKeydown(event) {
    if (!navOpen) {
        return;
    }

    if (event.key === "Escape") {
        event.preventDefault();
        setNavState(false, { returnFocus: true });
        return;
    }

    if (event.key !== "Tab") {
        return;
    }

    const sidebar = document.getElementById("sidebar");
    const focusable = sidebar
        ? Array.from(sidebar.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
            (element) => element.getClientRects().length > 0,
        )
        : [];

    if (!focusable.length) {
        return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (event.shiftKey) {
        if (document.activeElement === first || !sidebar.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
        }
    } else if (document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
}

function syncResponsiveChrome() {
    setNavState(mobileNavQuery.matches ? navOpen : false);
}

function bindNavigationDrawer() {
    const toggle = document.getElementById("menu-toggle");
    const closeButton = document.getElementById("nav-close");
    const backdrop = document.getElementById("nav-backdrop");
    const sidebar = document.getElementById("sidebar");

    toggle?.addEventListener("click", () => {
        setNavState(!navOpen, { focus: !navOpen });
    });

    closeButton?.addEventListener("click", () => {
        setNavState(false, { returnFocus: true });
    });

    backdrop?.addEventListener("click", () => {
        setNavState(false, { returnFocus: true });
    });

    sidebar?.addEventListener("click", (event) => {
        if (navOpen && event.target.closest("a[href]")) {
            setNavState(false, { returnFocus: true });
        }
    });

    document.addEventListener("keydown", handleNavKeydown);

    if (typeof mobileNavQuery.addEventListener === "function") {
        mobileNavQuery.addEventListener("change", syncResponsiveChrome);
    } else {
        mobileNavQuery.addListener(syncResponsiveChrome);
    }

    const closePickerOnDesktop = () => {
        if (!mobilePickerQuery.matches) {
            closeTextSizePanel();
        }
    };

    if (typeof mobilePickerQuery.addEventListener === "function") {
        mobilePickerQuery.addEventListener("change", closePickerOnDesktop);
    } else {
        mobilePickerQuery.addListener(closePickerOnDesktop);
    }
}

function syncShellControls() {
    const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    const icon = document.getElementById("theme-icon");
    const toggle = document.getElementById("theme-toggle");

    if (icon) {
        icon.textContent = theme === "dark" ? "☀" : "☾";
    }

    if (toggle) {
        const label = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
        toggle.setAttribute("aria-label", label);
        toggle.setAttribute("title", label);
    }

    const fontSize = ["small", "medium", "large"].includes(
        document.documentElement.dataset.fontSize,
    )
        ? document.documentElement.dataset.fontSize
        : "medium";

    const fontSelect = document.getElementById("font-size");

    if (fontSelect) {
        fontSelect.value = fontSize;
    }

    if (textSizeToggleLabel) {
        textSizeToggleLabel.textContent = FONT_SIZE_SHORT_LABELS[fontSize] || "M";
    }

    if (textSizePanel) {
        textSizePanel.querySelectorAll("[data-font-size-option]").forEach((option) => {
            const selected = option.dataset.fontSizeOption === fontSize;
            option.classList.toggle("is-selected", selected);
            option.setAttribute("aria-selected", String(selected));
        });
    }
}

function updateConnectionStatus(error = null) {
    const dot = document.getElementById("status-dot");
    const text = document.getElementById("guest-status-text");
    const pill = document.querySelector(".guest-status");

    if (!dot || !text) {
        return;
    }

    if (error) {
        dot.classList.add("is-offline");
        text.textContent = "Offline";
        pill?.setAttribute("title", "The API is unreachable. Bible reading still works when cached.");
    } else {
        dot.classList.remove("is-offline");
        text.textContent = "Guest";
        pill?.setAttribute(
            "title",
            "Your library is saved to an anonymous session in this browser.",
        );
    }
}

async function setTheme(theme) {
    document.documentElement.dataset.theme = theme;

    try {
        localStorage.setItem("sheeps.theme", theme);
    } catch (error) {
        /* Optional. */
    }

    const themeColor = document.querySelector('meta[name="theme-color"]');

    if (themeColor) {
        themeColor.setAttribute("content", theme === "dark" ? "#121817" : "#F6F7F3");
    }

    syncShellControls();

    if (sessionReady) {
        try {
            await savePreferences({ theme });
        } catch (error) {
            toast("Theme applied for now, but could not be saved.", "warning");
        }
    }
}

async function setFontSize(size) {
    document.documentElement.dataset.fontSize = size;

    try {
        localStorage.setItem("sheeps.fontSize", size);
    } catch (error) {
        /* Optional. */
    }

    syncShellControls();

    if (sessionReady) {
        try {
            await savePreferences({ font_size: size });
        } catch (error) {
            toast("Text size applied for now, but could not be saved.", "warning");
        }
    }
}

function bindShell() {
    syncResponsiveChrome();
    bindNavigationDrawer();

    document.getElementById("theme-toggle")?.addEventListener("click", () => {
        const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
        setTheme(current === "dark" ? "light" : "dark");
    });

    document.getElementById("font-size")?.addEventListener("change", (event) => {
        setFontSize(event.target.value);
    });

    textSizeToggle?.addEventListener("click", (event) => {
        event.stopPropagation();
        setTextSizePanelOpen(textSizePanel?.hidden ?? false);
    });

    textSizePanel?.addEventListener("click", (event) => {
        const option = event.target.closest("[data-font-size-option]");
        if (!option) {
            return;
        }
        const nextSize = option.dataset.fontSizeOption;
        closeTextSizePanel();
        if (nextSize) {
            setFontSize(nextSize);
        }
    });

    document.addEventListener("click", (event) => {
        if (textSizePanel && !textSizePanel.hidden && !event.target.closest("[data-text-size-control]")) {
            closeTextSizePanel();
        }
    });

    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && textSizePanel && !textSizePanel.hidden) {
            closeTextSizePanel();
            textSizeToggle?.focus();
        }
    });

    document.addEventListener("sheeps:preferences", (event) => {
        const prefs = event.detail;

        if (!prefs) {
            return;
        }

        if (prefs.theme) {
            document.documentElement.dataset.theme = prefs.theme;
        }

        if (prefs.font_size) {
            document.documentElement.dataset.fontSize = prefs.font_size;
        }

        syncShellControls();
    });

    document.addEventListener("click", (event) => {
        const closer = event.target.closest("[data-close-dialog]");

        if (closer) {
            closer.closest("dialog")?.close();
        }
    });

    document.querySelectorAll("dialog").forEach((dialog) => {
        dialog.addEventListener("click", (event) => {
            if (event.target === dialog) {
                dialog.close();
            }
        });
    });

    window.addEventListener("hashchange", () => {
        setNavState(false);
        renderRoute();
    });
}

/* -------------------------------------------------------------------------
 * Boot
 * ---------------------------------------------------------------------- */

async function boot() {
    window.__sheepsBooted = true;

    try {
        bindShell();
        syncShellControls();

        // Warm the Bible metadata in the background; the reader awaits it.
        getTranslations()
            .then(() => getBooks(getSelectedTranslation()))
            .catch(() => {});

        try {
            await api.ensureSession();
            sessionReady = true;
            updateConnectionStatus();
        } catch (error) {
            sessionReady = false;
            updateConnectionStatus(error);
            toast("Library features are unavailable while the API is offline.", "warning");
        }

        if (sessionReady) {
            try {
                await loadPreferences();
            } catch (error) {
                if (error?.status === 401) {
                    sessionReady = false;
                    updateConnectionStatus(error);
                    toast(
                        "Browser cookies are blocked or not persisting, so guest library features are unavailable.",
                        "warning",
                    );
                } else {
                    // Keep the locally saved theme/size from theme-init.js.
                    const current = getPreferences();

                    if (current) {
                        applyPreferences(current);
                    }
                }
            }
        }

        await renderRoute();
    } catch (error) {
        console.error(error);
        view.innerHTML = errorView(
            error?.message || "Unable to initialize Sheep's.",
            '<button class="button button-primary" type="button" data-boot-retry>Try again</button>',
        );
        view.querySelector("[data-boot-retry]")?.addEventListener("click", () => boot());
    }
}

boot();
