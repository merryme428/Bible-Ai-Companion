import { api } from "../api.js";
import { getSelectedTranslation } from "../data.js";
import {
    confirmDialog,
    emptyState,
    escapeHtml,
    errorView,
    formatRelative,
    loadingView,
    renderMessage,
    setBusy,
    toast,
} from "../ui.js";

const SUGGESTIONS = [
    "What does it mean to be born again?",
    "How can I start reading the Bible?",
    "What is the message of Psalm 23?",
    "How do I pray when I feel distant from God?",
];

const DESKTOP_PLACEHOLDER = "Ask about a passage, a theme, or your walk in faith…";
const MOBILE_PLACEHOLDER = "Ask about Scripture…";

function messageTime(value) {
    const relative = formatRelative(value);
    return relative ? `<time>${escapeHtml(relative)}</time>` : "";
}

function userMessageHtml(message) {
    return `
        <article class="message message-user" data-message-id="${Number(message.id) || ""}">
            <div class="message-avatar" aria-hidden="true">You</div>
            <div class="message-body">
                <div class="message-content">${escapeHtml(message.content).replace(/\n/g, "<br>")}</div>
                ${messageTime(message.created_at)}
            </div>
        </article>
    `;
}

function assistantMessageHtml(message) {
    return `
        <article class="message message-assistant" data-message-id="${Number(message.id) || ""}">
            <div class="message-avatar" aria-hidden="true">✧</div>
            <div class="message-body">
                <div class="message-content">${renderMessage(message.content)}</div>
                ${messageTime(message.created_at)}
            </div>
        </article>
    `;
}

function friendlyError(error) {
    let message = error?.message || "Something went wrong.";

    if (error?.status === 429 && error.retryAfter) {
        message += ` Try again in about ${error.retryAfter} second${error.retryAfter === 1 ? "" : "s"}.`;
    }

    return message;
}

export default async function renderAI(root, ctx, route) {
    const requestedId = Number.parseInt(route.segments[1] || "", 10) || null;
    const initialDraft = route.query.get("draft") || "";

    root.innerHTML = `
        <header class="view-head">
            <div>
            <span class="eyebrow">Sheep's</span>
                <h1>A conversation in <span class="accent">the Word.</span></h1>
                <p class="view-sub">
                    Ask questions, explore passages, and think through Scripture with Sheep's.
                </p>
            </div>
        </header>

        <div class="ai-layout">
            <aside class="ai-sidebar" id="ai-sidebar" aria-label="Conversation history">
                <div class="ai-sidebar-head">
                    <span class="eyebrow">CONVERSATIONS</span>
                    <div class="ai-sidebar-head-actions">
                        <button class="button button-primary button-small" type="button" id="new-chat">
                            + New Chat
                        </button>
                        <button
                            class="icon-button ai-drawer-close"
                            type="button"
                            id="ai-drawer-close"
                            aria-label="Close conversations"
                            title="Close conversations"
                        >✕</button>
                    </div>
                </div>

                <div class="conversation-list" id="conversation-list">
                    <div class="conversation-empty">Loading…</div>
                </div>
            </aside>

            <section class="ai-panel">
                <div class="ai-mobile-bar">
                    <button
                        class="ai-drawer-toggle"
                        type="button"
                        id="ai-drawer-toggle"
                        aria-controls="ai-sidebar"
                        aria-expanded="false"
                    >
                        <span class="ai-drawer-toggle-icon" aria-hidden="true">☰</span>
                        <span>Conversations</span>
                    </button>
                    <button
                        class="button button-primary button-small"
                        type="button"
                        id="new-chat-mobile"
                    >
                        + New Chat
                    </button>
                </div>

                <div class="chat-area" id="chat-area"></div>

                <form class="composer" id="composer">
                    <label class="visually-hidden" for="composer-input">Your question</label>
                    <textarea
                        id="composer-input"
                        rows="1"
                        maxlength="20000"
                        placeholder="Ask about a passage, a theme, or your walk in faith…"
                    ></textarea>
                    <button class="button button-primary" type="submit" id="send-button">
                        Send
                    </button>
                </form>

                <p class="composer-hint">Enter to send · Shift + Enter for a new line</p>
            </section>
        </div>

        <div class="ai-drawer-backdrop" id="ai-drawer-backdrop" aria-hidden="true"></div>
    `;

    const listElement = document.getElementById("conversation-list");
    const chatArea = document.getElementById("chat-area");
    const composer = document.getElementById("composer");
    const input = document.getElementById("composer-input");
    const sendButton = document.getElementById("send-button");
    const newChatButton = document.getElementById("new-chat");
    const newChatMobileButton = document.getElementById("new-chat-mobile");
    const sidebar = document.getElementById("ai-sidebar");
    const drawerBackdrop = document.getElementById("ai-drawer-backdrop");
    const drawerToggle = document.getElementById("ai-drawer-toggle");
    const drawerClose = document.getElementById("ai-drawer-close");
    const mobileDrawerQuery = window.matchMedia("(max-width: 980px)");

    const state = {
        conversations: [],
        activeId: requestedId,
        sending: false,
        drawerOpen: false,
        drawerReturnFocus: null,
    };

    const FOCUSABLE_SELECTOR = [
        "a[href]",
        "button:not([disabled])",
        "input:not([disabled])",
        "select:not([disabled])",
        "textarea:not([disabled])",
        '[tabindex]:not([tabindex="-1"])',
    ].join(",");

    function setDrawerState(open, { focus = false, returnFocus = false } = {}) {
        if (!sidebar || !drawerBackdrop || !drawerToggle) {
            return;
        }

        const shouldOpen = mobileDrawerQuery.matches && Boolean(open);

        if (shouldOpen && !state.drawerOpen) {
            state.drawerReturnFocus = document.activeElement;
        }

        state.drawerOpen = shouldOpen;

        sidebar.classList.toggle("is-open", shouldOpen);
        drawerBackdrop.classList.toggle("is-open", shouldOpen);
        document.body.classList.toggle("ai-drawer-open", shouldOpen);
        drawerToggle.setAttribute("aria-expanded", String(shouldOpen));

        if (mobileDrawerQuery.matches) {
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
            drawerClose?.focus();
        } else if (!shouldOpen && returnFocus) {
            const candidate = state.drawerReturnFocus;
            const target =
                candidate
                && candidate.isConnected
                && candidate !== document.body
                && !sidebar.contains(candidate)
                    ? candidate
                    : drawerToggle;
            state.drawerReturnFocus = null;
            target?.focus?.();
        } else if (!shouldOpen) {
            state.drawerReturnFocus = null;
        }
    }

    function handleDrawerKeydown(event) {
        if (!state.drawerOpen || !sidebar || document.querySelector("dialog[open]")) {
            return;
        }

        if (event.key === "Escape") {
            event.preventDefault();
            setDrawerState(false, { returnFocus: true });
            return;
        }

        if (event.key !== "Tab") {
            return;
        }

        const focusable = Array.from(sidebar.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
            (element) => element.getClientRects().length > 0,
        );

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

    function syncInputPlaceholder() {
        input.placeholder = mobileDrawerQuery.matches
            ? MOBILE_PLACEHOLDER
            : DESKTOP_PLACEHOLDER;
    }

    function handleMobileDrawerChange() {
        setDrawerState(false);
        syncInputPlaceholder();
    }

    function autoResize() {
        input.style.height = "auto";
        input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
    }

    function scrollToBottom() {
        chatArea.scrollTop = chatArea.scrollHeight;
    }

    function renderConversationList() {
        if (!state.conversations.length) {
            listElement.innerHTML = '<p class="conversation-empty">No conversations yet.</p>';
            return;
        }

        listElement.innerHTML = state.conversations
            .map((conversation) => {
                const active = Number(conversation.id) === state.activeId;

                return `
                    <div class="conversation-item${active ? " is-active" : ""}">
                        <a class="conversation-open" href="#/ai/${Number(conversation.id)}">
                            <span class="conversation-title">${escapeHtml(conversation.title)}</span>
                            <span class="conversation-meta">${escapeHtml(formatRelative(conversation.updated_at))}</span>
                        </a>
                        <button
                            class="conversation-delete"
                            type="button"
                            data-delete="${Number(conversation.id)}"
                            aria-label="Delete conversation"
                            title="Delete conversation"
                        >✕</button>
                    </div>
                `;
            })
            .join("");
    }

    function renderEmptyChat() {
        state.activeId = null;
        renderConversationList();
        document.title = "AI Bible Study | Sheep's";

        chatArea.innerHTML = `
            <div class="chat-empty">
                <div class="chat-empty-icon" aria-hidden="true">✧</div>
                <span class="eyebrow">SHEEP'S AI STUDY</span>
                <h2>Ask anything about Scripture.</h2>
                <p>
                    Sheep's is here to help you understand passages, explore themes,
                    and reflect on God's Word. Your conversation is saved to this guest session.
                </p>

                <div class="suggestion-grid">
                    ${SUGGESTIONS.map(
                        (suggestion) => `
                            <button type="button" class="suggestion" data-suggestion="${escapeHtml(suggestion)}">
                                ${escapeHtml(suggestion)}
                            </button>
                        `,
                    ).join("")}
                </div>
            </div>
        `;
    }

    function currentLog() {
        return document.getElementById("chat-log") || chatArea;
    }

    function appendTyping() {
        const element = document.createElement("article");
        element.className = "message message-assistant is-typing";
        element.dataset.typing = "true";
        element.innerHTML = `
            <div class="message-avatar" aria-hidden="true">✧</div>
            <div class="message-body">
                <div class="message-content typing-dots" aria-label="Sheep's is thinking">
                    <span></span><span></span><span></span>
                </div>
            </div>
        `;
        currentLog().appendChild(element);
        scrollToBottom();
        return element;
    }

    function clearRetryNotice() {
        chatArea.querySelectorAll("[data-retry-notice]").forEach((node) => node.remove());
    }

    function appendRetryNotice({ conversationId, userMessageId, message, retryable = true }) {
        clearRetryNotice();

        const notice = document.createElement("div");
        notice.className = "chat-retry-notice";
        notice.dataset.retryNotice = "true";
        notice.setAttribute("role", "status");
        notice.innerHTML = `
            <div class="chat-retry-copy">
                <span class="chat-retry-icon" aria-hidden="true">!</span>
                <p>${escapeHtml(message)}</p>
            </div>
            ${
                retryable && conversationId && userMessageId
                    ? '<button class="button button-ghost button-small" type="button" data-retry-reply>Retry</button>'
                    : ""
            }
        `;

        const retryButton = notice.querySelector("[data-retry-reply]");
        if (retryButton) {
            retryButton.onclick = () => retrySavedMessage(conversationId, userMessageId);
        }

        currentLog().appendChild(notice);
        scrollToBottom();
    }

    function appendAssistant(message) {
        clearRetryNotice();
        const wrapper = document.createElement("div");
        wrapper.innerHTML = assistantMessageHtml(message);
        const element = wrapper.firstElementChild;
        currentLog().appendChild(element);
        scrollToBottom();
    }

    async function refreshConversationList() {
        const data = await api.get("/api/ai/conversations/?limit=200");
        state.conversations = data.conversations || [];
        renderConversationList();
    }

    async function loadConversation(id) {
        state.activeId = id;
        renderConversationList();

        chatArea.innerHTML = loadingView("Opening conversation…");
        input.disabled = true;
        sendButton.disabled = true;

        try {
            const [conversation, messages] = await Promise.all([
                api.get(`/api/ai/conversations/${id}`),
                api.get(`/api/ai/conversations/${id}/messages?limit=200`),
            ]);

            if (!ctx.isCurrent()) {
                return;
            }

            const title = conversation.conversation?.title || "Conversation";
            document.title = `${title} | Sheep's`;

            const list = messages.messages || [];

            chatArea.innerHTML = `
                <div class="chat-head">
                    <div>
                        <span class="eyebrow">CONVERSATION</span>
                        <h2>${escapeHtml(title)}</h2>
                    </div>
                    <button class="button button-ghost button-small" type="button" id="delete-conversation">
                        Delete
                    </button>
                </div>

                <div class="chat-log" id="chat-log">
                    ${list.map((message) =>
                        message.role === "user"
                            ? userMessageHtml(message)
                            : assistantMessageHtml(message),
                    ).join("")}
                </div>
            `;

            const log = document.getElementById("chat-log");

            if (!log.children.length) {
                log.innerHTML = `
                    <p class="chat-start-note">
                        This conversation is waiting for its first question.
                    </p>
                `;
            } else {
                const lastMessage = list[list.length - 1];
                if (lastMessage && lastMessage.role === "user" && Number(lastMessage.id)) {
                    appendRetryNotice({
                        conversationId: id,
                        userMessageId: Number(lastMessage.id),
                        message: "Sheep's didn't finish replying to this message yet.",
                        retryable: true,
                    });
                }
            }

            document.getElementById("delete-conversation").onclick = () => deleteConversation(id);
            scrollToBottom();
        } catch (error) {
            if (!ctx.isCurrent() || ctx.signal.aborted) {
                return;
            }

            if (error.status === 404) {
                toast("That conversation no longer exists.", "warning");
                renderEmptyChat();
                return;
            }

            chatArea.innerHTML = errorView(
                friendlyError(error),
                '<button class="button button-primary" type="button" data-retry>Try again</button>',
            );

            chatArea.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        } finally {
            if (ctx.isCurrent()) {
                input.disabled = false;
                sendButton.disabled = false;
            }
        }
    }

    async function refreshListQuietly() {
        try {
            await refreshConversationList();
        } catch (error) {
            /* The chat itself still works; the sidebar can catch up later. */
        }
    }

    async function retrySavedMessage(conversationId, userMessageId) {
        if (state.sending || !conversationId || !userMessageId) {
            return;
        }

        if (!ctx.sessionReady) {
            toast("AI study needs a connection to the API.", "warning");
            return;
        }

        state.sending = true;
        setBusy(sendButton, true, "Retrying…");
        input.disabled = true;
        clearRetryNotice();

        const typing = appendTyping();

        try {
            const response = await api.post(
                `/api/ai/conversations/${conversationId}/messages/${userMessageId}/retry`,
                { translation: getSelectedTranslation() },
            );

            typing.remove();
            appendAssistant(response.assistant_message);
            refreshListQuietly();
        } catch (error) {
            typing.remove();

            if (error.status === 404) {
                toast("That message or conversation no longer exists.", "warning");
                state.activeId = null;
                ctx.navigate("#/ai");
            } else {
                appendRetryNotice({
                    conversationId,
                    userMessageId,
                    message: friendlyError(error),
                    retryable: error.retryable !== false,
                });
            }
        } finally {
            state.sending = false;
            setBusy(sendButton, false);
            input.disabled = false;
        }
    }

    async function sendMessage() {
        const text = input.value.trim();

        if (!text || state.sending) {
            return;
        }

        if (!ctx.sessionReady) {
            toast("AI study needs a connection to the API.", "warning");
            return;
        }

        state.sending = true;
        setBusy(sendButton, true, "Sending…");
        input.disabled = true;
        clearRetryNotice();

        const failedDraft = text;
        input.value = "";
        autoResize();

        // Optimistic user bubble.
        const wrapper = document.createElement("div");
        wrapper.innerHTML = userMessageHtml({ content: text, created_at: new Date().toISOString() });
        const optimistic = wrapper.firstElementChild;
        optimistic.dataset.optimistic = "true";

        const empty = chatArea.querySelector(".chat-empty");

        if (empty) {
            chatArea.innerHTML = '<div class="chat-log" id="chat-log"></div>';
        }

        currentLog().appendChild(optimistic);
        scrollToBottom();

        const typing = appendTyping();

        let conversationId = state.activeId;

        try {
            if (!conversationId) {
                const title = text.length > 60 ? `${text.slice(0, 57)}…` : text;
                const created = await api.post("/api/ai/conversations/", { title });

                conversationId = created.conversation.id;
                state.activeId = conversationId;
                state.conversations.unshift(created.conversation);
                renderConversationList();

                window.history.replaceState(null, "", `#/ai/${conversationId}`);

                const log = document.getElementById("chat-log");

                if (log && !chatArea.querySelector(".chat-head")) {
                    log.insertAdjacentHTML(
                        "beforebegin",
                        `
                            <div class="chat-head">
                                <div>
                                    <span class="eyebrow">CONVERSATION</span>
                                    <h2>${escapeHtml(created.conversation.title)}</h2>
                                </div>
                            </div>
                        `,
                    );
                }
            }

            const response = await api.post(
                `/api/ai/conversations/${conversationId}/messages`,
                {
                    content: text,
                    translation: getSelectedTranslation(),
                },
            );

            typing.remove();
            if (response.data?.id) {
                optimistic.dataset.messageId = String(response.data.id);
            }
            delete optimistic.dataset.optimistic;
            appendAssistant(response.assistant_message);
            refreshListQuietly();
        } catch (error) {
            typing.remove();

            if (error?.userMessageId) {
                // User message was already persisted; keep it visible and let
                // the user retry AI generation without duplicating their turn.
                optimistic.dataset.messageId = String(error.userMessageId);
                delete optimistic.dataset.optimistic;

                appendRetryNotice({
                    conversationId: error.conversationId || conversationId,
                    userMessageId: error.userMessageId,
                    message: friendlyError(error),
                    retryable: error.retryable !== false,
                });
                refreshListQuietly();
            } else {
                optimistic.remove();

                if (!input.value.trim()) {
                    input.value = failedDraft;
                    autoResize();
                }

                if (error.status === 404) {
                    toast("That conversation no longer exists. Starting a new one.", "warning");
                    state.activeId = null;
                    ctx.navigate("#/ai");
                } else {
                    toast(friendlyError(error), "warning");
                }
            }
        } finally {
            state.sending = false;
            setBusy(sendButton, false);
            input.disabled = false;
            input.focus();
        }
    }

    async function deleteConversation(id) {
        const target = state.conversations.find((item) => Number(item.id) === Number(id));
        const name = target?.title || "this conversation";

        const confirmed = await confirmDialog({
            title: "Delete this conversation?",
            message: `“${name}” and all of its messages will be removed. This cannot be undone.`,
            confirmLabel: "Delete",
        });

        if (!confirmed) {
            return;
        }

        try {
            await api.del(`/api/ai/conversations/${id}`);
            toast("Conversation deleted.");

            if (state.activeId === id) {
                ctx.navigate("#/ai");
            } else {
                state.conversations = state.conversations.filter(
                    (item) => Number(item.id) !== Number(id),
                );
                renderConversationList();
            }
        } catch (error) {
            toast(friendlyError(error), "warning");
        }
    }

    const startNewChat = () => {
        setDrawerState(false);
        ctx.navigate("#/ai");
    };

    composer.onsubmit = (event) => {
        event.preventDefault();
        sendMessage();
    };

    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            composer.requestSubmit();
        }
    });

    input.addEventListener("input", autoResize);

    newChatButton.onclick = startNewChat;
    if (newChatMobileButton) {
        newChatMobileButton.onclick = startNewChat;
    }

    listElement.onclick = (event) => {
        const deleteButton = event.target.closest("[data-delete]");

        if (deleteButton) {
            event.preventDefault();
            deleteConversation(Number(deleteButton.dataset.delete));
            return;
        }

        if (event.target.closest(".conversation-open") && state.drawerOpen) {
            setDrawerState(false, { returnFocus: true });
        }
    };

    drawerToggle?.addEventListener("click", () => setDrawerState(true, { focus: true }));
    drawerClose?.addEventListener("click", () => setDrawerState(false, { returnFocus: true }));
    drawerBackdrop?.addEventListener("click", () => setDrawerState(false, { returnFocus: true }));
    document.addEventListener("keydown", handleDrawerKeydown);

    if (typeof mobileDrawerQuery.addEventListener === "function") {
        mobileDrawerQuery.addEventListener("change", handleMobileDrawerChange);
    } else {
        mobileDrawerQuery.addListener(handleMobileDrawerChange);
    }

    setDrawerState(false);
    syncInputPlaceholder();

    const cleanup = () => {
        document.removeEventListener("keydown", handleDrawerKeydown);

        if (typeof mobileDrawerQuery.removeEventListener === "function") {
            mobileDrawerQuery.removeEventListener("change", handleMobileDrawerChange);
        } else {
            mobileDrawerQuery.removeListener(handleMobileDrawerChange);
        }

        document.body.classList.remove("ai-drawer-open");
    };

    chatArea.onclick = (event) => {
        const suggestion = event.target.closest("[data-suggestion]");

        if (suggestion) {
            input.value = suggestion.dataset.suggestion;
            autoResize();
            input.focus();
        }
    };

    if (!ctx.sessionReady) {
        chatArea.innerHTML = emptyState({
            icon: "✧",
            title: "AI study is unavailable",
            message: "The API is offline right now. Reading the Bible still works; please reconnect to start a conversation.",
            action: '<a class="button button-primary" href="#/read/JHN/3">Open the reader</a>',
        });
        input.disabled = true;
        sendButton.disabled = true;
        return cleanup;
    }

    try {
        const data = await api.get("/api/ai/conversations/?limit=200");
        state.conversations = data.conversations || [];
        renderConversationList();
    } catch (error) {
        listElement.innerHTML = `<p class="conversation-empty">${escapeHtml(friendlyError(error))}</p>`;
    }

    if (requestedId) {
        await loadConversation(requestedId);
    } else {
        renderEmptyChat();
    }

    if (initialDraft) {
        input.value = initialDraft;
        autoResize();
        input.focus();
    } else if (!input.disabled) {
        input.focus();
    }

    return cleanup;
}
