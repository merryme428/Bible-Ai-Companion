/* Runs before the stylesheet so the first paint matches the saved theme. */
(function () {
    "use strict";

    var root = document.documentElement;
    root.classList.add("has-js");

    try {
        var savedTheme = localStorage.getItem("sheeps.theme");
        var savedSize = localStorage.getItem("sheeps.fontSize");

        if (savedTheme === "light" || savedTheme === "dark") {
            root.dataset.theme = savedTheme;
        } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
            root.dataset.theme = "dark";
        } else {
            root.dataset.theme = "light";
        }

        if (savedSize === "small" || savedSize === "medium" || savedSize === "large") {
            root.dataset.fontSize = savedSize;
        } else {
            root.dataset.fontSize = "medium";
        }
    } catch (error) {
        /* Private mode can block localStorage. Fall back to defaults. */
        root.dataset.theme = "light";
        root.dataset.fontSize = "medium";
    }

    var bootFailedMessage = "";

    function showBootError(message) {
        var view = document.getElementById("view");

        if (!view || window.__sheepsBooted) {
            return;
        }

        view.innerHTML =
            '<div class="empty-state error-state">' +
                '<div class="empty-icon" aria-hidden="true">!</div>' +
                "<h3>Unable to start Sheep's</h3>" +
                "<p></p>" +
                '<button class="button button-primary" type="button" id="boot-reload">Reload page</button>' +
            "</div>";

        var text = view.querySelector("p");
        if (text) {
            text.textContent = message;
        }

        var reloadButton = document.getElementById("boot-reload");
        if (reloadButton) {
            reloadButton.addEventListener("click", function () {
                window.location.reload();
            });
        }
    }

    window.addEventListener(
        "error",
        function (event) {
            var target = event && event.target;
            if (target && target.tagName === "SCRIPT" && target.hasAttribute("data-app-entry")) {
                bootFailedMessage =
                    "Some application scripts failed to load. Check your connection and reload the page.";
                showBootError(bootFailedMessage);
            }
        },
        true
    );

    document.addEventListener("DOMContentLoaded", function () {
        if (window.location.protocol === "file:") {
            showBootError(
                "Sheep's cannot load its JavaScript modules directly from disk. Open the hosted site or run the local server."
            );
            return;
        }

        if (bootFailedMessage) {
            showBootError(bootFailedMessage);
            return;
        }

        window.setTimeout(function () {
            if (!window.__sheepsBooted) {
                showBootError(
                    "The application took too long to initialize. Please reload the page."
                );
            }
        }, 10000);
    });
})();
