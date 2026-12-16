/*
 * Capacitor Android shell glue.
 *
 * Bundled by esbuild into dist/js/native-shell.bundle.js and only loaded when
 * running inside the native app (see app.js). The website never requests it.
 */

import { App } from "@capacitor/app";
import { Keyboard } from "@capacitor/keyboard";
import { SystemBars } from "@capacitor/core";

const LIGHT_SYSTEM_BARS = "LIGHT"; // dark icons on a light background
const DARK_SYSTEM_BARS = "DARK"; // light icons on a dark background

async function syncSystemBars() {
    const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";

    try {
        await SystemBars.setStyle({
            style: theme === "dark" ? DARK_SYSTEM_BARS : LIGHT_SYSTEM_BARS,
        });
    } catch (error) {
        console.warn("Unable to update system bar style.", error);
    }
}

export async function initNativeShell({ onBack, onResume } = {}) {
    // Hardware / gesture back: close overlays, go back in history, or let the
    // native side minimize the app.
    await App.addListener("backButton", async () => {
        let action = "exit";

        try {
            action = (await onBack?.()) || "exit";
        } catch (error) {
            console.error("Back handler failed.", error);
        }

        if (action === "exit") {
            try {
                await App.minimizeApp();
            } catch (error) {
                console.warn("Unable to minimize the app.", error);
            }
        }
    });

    await App.addListener("resume", () => {
        document.dispatchEvent(new CustomEvent("sheeps:native-resume"));
        onResume?.();
    });

    // Keep the status/navigation bar icon colours in sync with the app theme.
    syncSystemBars();
    new MutationObserver(syncSystemBars).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
    });

    // Keyboard: expose a body class for layout tweaks and keep the focused
    // field and chat scrolled into view once the keyboard settles.
    const setKeyboardOpen = (open) => {
        document.body.classList.toggle("keyboard-open", open);

        if (!open) {
            return;
        }

        requestAnimationFrame(() => {
            const active = document.activeElement;

            if (active && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) {
                active.scrollIntoView({ block: "nearest" });
            }

            const chatArea = document.querySelector(".chat-area");
            if (chatArea) {
                chatArea.scrollTop = chatArea.scrollHeight;
            }

            window.dispatchEvent(new Event("resize"));
        });
    };

    await Keyboard.addListener("keyboardDidShow", () => setKeyboardOpen(true));
    await Keyboard.addListener("keyboardDidHide", () => setKeyboardOpen(false));
}
