/* Runs before the stylesheet so the first paint matches the saved theme. */
(function () {
    "use strict";

    var root = document.documentElement;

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
})();
