import { api } from "../api.js";
import {
    canUseApi,
    getConnectivity,
    isDeviceOffline,
    subscribeConnectivity,
} from "../connectivity.js";
import { getSelectedTranslation } from "../data.js";
import { iconSvg } from "../icons.js";
import {
    clearAiDraft,
    readAiDraft,
    readCachedConversationMessages,
    readCachedConversations,
    removeCachedConversation,
    writeAiDraft,
    writeCachedConversationMessages,
    writeCachedConversations,
} from "../storage.js";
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
            <div class="message-avatar" aria-hidden="true">${iconSvg("sparkles", { size: 16 })}</div>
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
        <header class="view-head ai-view-head">
            <div>
                <span class="eyebrow">SHEEP'S AI COMPANION</span>
                <h1>A conversation in <span class="accent">the Word.</span></h1>
            </div>
            <p class="view-sub">
                Ask questions, explore passages, and think through Scripture with Sheep's.
            </p>
        </header>

        <div class="ai-layout">
            <aside class="ai-sidebar" id="ai-sidebar" aria-label="Conversation history">
                <div class="ai-sidebar-head">
                    <span class="eyebrow">CONVERSATIONS</span>
                    <div class="ai-sidebar-head-actions">
                        <button class="button button-primary button-small" type="button" id="new-chat">
                            ${iconSvg("plus", { size: 14 })}
                            <span>New Chat</span>
                        </button>
                        <button
                            class="icon-button ai-drawer-close"
                            type="button"
                            id="ai-drawer-close"
                            aria-label="Close conversations"
                            title="Close conversations"
                        >${iconSvg("x", { size: 16 })}</button>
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
                        <span class="ai-drawer-toggle-icon" aria-hidden="true">${iconSvg("messageSquare", { size: 15 })}</span>
                        <span>Conversations</span>
                    </button>
                    <button
                        class="button button-primary button-small"
                        type="button"
                        id="new-chat-mobile"
                    >
                        ${iconSvg("plus", { size: 14 })}
                        <span>New Chat</span>
                    </button>
                </div>

                <div class="chat-area" id="chat-area"></div>

                <div class="composer-status" id="composer-status" role="status" aria-live="polite" hidden></div>

                <div class="composer-dock">
                    <form class="composer" id="composer">
                        <label class="visually-hidden" for="composer-input">Your question</label>
                        <div class="composer-box">
                            <textarea
                                id="composer-input"
                                rows="1"
                                maxlength="20000"
                                placeholder="Ask about a passage, a theme, or your walk in faith…"
                            ></textarea>
                            <button class="button button-primary composer-send" type="submit" id="send-button">
                                <span>Send</span>
                                ${iconSvg("send", { size: 15 })}
                            </button>
                        </div>
                    </form>

                    <p class="composer-hint">Enter to send · Shift + Enter for a new line</p>
                </div>
            </section>
        </div>

        <div class="ai-drawer-backdrop" id="ai-drawer-backdrop" aria-hidden="true"></div>
    `;

    const listElement = document.getElementById("conversation-list");
    const chatArea = document.getElementById("chat-area");
    const composer = document.getElementById("composer");
    const composerStatus = document.getElementById("composer-status");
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
        conversationsFromCache: false,
        activeId: requestedId,
        activeConversation: null,
        activeMessages: [],
        activeUncachedOffline: false,
        activeFromCache: false,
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

    function persistCurrentDraft() {
        writeAiDraft(state.activeId, input.value);
    }

    function syncComposerAvailability() {
        const connectivity = getConnectivity();
        const readyToSend = canUseApi() && !state.sending;

        // Always allow composing messages even while offline.
        input.disabled = state.sending;
        sendButton.disabled = !readyToSend;

        // Keep delete/retry controls aligned with backend availability.
        const deleteConversationBtn = document.getElementById("delete-conversation");
        if (deleteConversationBtn) {
            deleteConversationBtn.disabled = !canUseApi();
            deleteConversationBtn.title = canUseApi()
                ? "Delete conversation"
                : "Reconnect to delete conversations";
        }

        chatArea.querySelectorAll("[data-retry-reply]").forEach((button) => {
            button.disabled = !canUseApi() || state.sending;
        });

        listElement.querySelectorAll("[data-delete]").forEach((button) => {
            button.disabled = !canUseApi();
            button.title = canUseApi()
                ? "Delete conversation"
                : "Reconnect to delete conversations";
        });

        if (!composerStatus) {
            return;
        }

        if (connectivity.isOffline) {
            composerStatus.hidden = false;
            composerStatus.innerHTML = `
                <span class="offline-inline-dot" aria-hidden="true"></span>
                <span>You're offline. An internet connection is required to send messages — your draft is saved.</span>
            `;
            return;
        }

        if (connectivity.isWaking) {
            composerStatus.hidden = false;
            composerStatus.innerHTML = `
                <span class="offline-inline-dot is-warm" aria-hidden="true"></span>
                <span>Waking up server… You can compose your message now.</span>
            `;
            return;
        }

        if (connectivity.isApiUnavailable) {
            composerStatus.hidden = false;
            const detail = connectivity.reason === "timeout"
                ? "Sheep's server is responding slowly. Your draft is saved and sending will resume automatically."
                : "Sheep's AI service is temporarily unreachable. Your draft is saved and sending will resume automatically.";
            composerStatus.innerHTML = `
                <span class="offline-inline-dot is-warm" aria-hidden="true"></span>
                <span>${escapeHtml(detail)}</span>
            `;
            return;
        }

        if (connectivity.isSessionBlocked) {
            composerStatus.hidden = false;
            composerStatus.innerHTML = `
                <span class="offline-inline-dot is-warm" aria-hidden="true"></span>
                <span>Cookies are blocked in this browser, so messages can't be sent right now. Your draft is saved.</span>
            `;
            return;
        }

        if (!connectivity.sessionReady) {
            composerStatus.hidden = false;
            composerStatus.innerHTML = `
                <span class="offline-inline-dot is-warm" aria-hidden="true"></span>
                <span>Connecting to Sheep's… You can compose your message now.</span>
            `;
            return;
        }

        composerStatus.hidden = true;
        composerStatus.innerHTML = "";
    }

    function renderConversationList() {
        const offline = !canUseApi();

        if (!state.conversations.length) {
            listElement.innerHTML = offline
                ? '<p class="conversation-empty">No saved conversations on this device yet.</p>'
                : '<p class="conversation-empty">No conversations yet.</p>';
            return;
        }

        const cacheBanner = offline && state.conversationsFromCache
            ? '<p class="conversation-cache-note">Saved conversations · offline</p>'
            : "";

        listElement.innerHTML = cacheBanner + state.conversations
            .map((conversation) => {
                const active = Number(conversation.id) === state.activeId;
                const hasCachedBody = Boolean(readCachedConversationMessages(conversation.id));
                const offlineTag = offline && !hasCachedBody
                    ? '<span class="conversation-offline-hint">Online only</span>'
                    : "";

                return `
                    <div class="conversation-item${active ? " is-active" : ""}">
                        <a class="conversation-open" href="#/ai/${Number(conversation.id)}">
                            <span class="conversation-title">${escapeHtml(conversation.title)}</span>
                            <span class="conversation-meta">
                                ${escapeHtml(formatRelative(conversation.updated_at))}
                                ${offlineTag}
                            </span>
                        </a>
                        <button
                            class="conversation-delete"
                            type="button"
                            data-delete="${Number(conversation.id)}"
                            aria-label="Delete conversation"
                            title="${offline ? "Reconnect to delete conversations" : "Delete conversation"}"
                            ${offline ? "disabled" : ""}
                        >${iconSvg("trash", { size: 14 })}</button>
                    </div>
                `;
            })
            .join("");
    }

    function renderEmptyChat() {
        state.activeId = null;
        state.activeConversation = null;
        state.activeMessages = [];
        state.activeUncachedOffline = false;
        state.activeFromCache = false;
        renderConversationList();
        document.title = "AI Bible Study | Sheep's";

        chatArea.innerHTML = `
            <div class="chat-empty">
                <div class="chat-empty-logo" aria-hidden="true">
                    <img src="/images/logo.webp" alt="" width="44" height="44">
                </div>
                <span class="eyebrow">SHEEP'S</span>
                <h2>Ask anything about Scripture.</h2>
                <p>
                    Sheep's is here to help you understand passages, explore themes,
                    and reflect on God's Word. Your conversation is saved to this guest session.
                </p>

                <div class="suggestion-grid">
                    ${SUGGESTIONS.map(
                        (suggestion) => `
                            <button type="button" class="suggestion" data-suggestion="${escapeHtml(suggestion)}">
                                <span>${escapeHtml(suggestion)}</span>
                                <span class="suggestion-arrow" aria-hidden="true">${iconSvg("arrowRight", { size: 14 })}</span>
                            </button>
                        `,
                    ).join("")}
                </div>
            </div>
        `;
    }

    function renderConversationMessages(conversationObj, list, { fromCache = false } = {}) {
        const id = Number(conversationObj?.id || state.activeId);
        const title = conversationObj?.title || "Conversation";
        state.activeConversation = conversationObj || { id, title };
        state.activeMessages = Array.isArray(list) ? list.slice() : [];
        state.activeUncachedOffline = false;
        state.activeFromCache = fromCache;

        document.title = `${title} | Sheep's`;

        const offlineNote = fromCache && !canUseApi()
            ? `
                <div class="offline-inline-note is-compact" role="status">
                    <span class="offline-inline-dot" aria-hidden="true"></span>
                    <p>Showing saved conversation history. Reconnect to continue chatting.</p>
                </div>
            `
            : "";

        chatArea.innerHTML = `
            <div class="chat-head">
                <div class="chat-head-inner">
                    <div class="chat-head-title">
                        <span class="eyebrow">CONVERSATION</span>
                        <h2>${escapeHtml(title)}</h2>
                    </div>
                    <button
                        class="button button-ghost button-small"
                        type="button"
                        id="delete-conversation"
                        ${canUseApi() ? "" : "disabled"}
                    >
                        ${iconSvg("trash", { size: 14 })}
                        <span>Delete</span>
                    </button>
                </div>
            </div>

            ${offlineNote}

            <div class="chat-log" id="chat-log">
                ${state.activeMessages.map((message) =>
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
            const lastMessage = state.activeMessages[state.activeMessages.length - 1];
            if (lastMessage && lastMessage.role === "user" && Number(lastMessage.id)) {
                appendRetryNotice({
                    conversationId: id,
                    userMessageId: Number(lastMessage.id),
                    message: canUseApi()
                        ? "Sheep's didn't finish replying to this message yet."
                        : "Sheep's didn't finish replying yet. You can retry once reconnected.",
                    retryable: true,
                });
            }
        }

        const deleteBtn = document.getElementById("delete-conversation");
        if (deleteBtn) {
            deleteBtn.onclick = () => deleteConversation(id);
        }

        scrollToBottom();
        syncComposerAvailability();
    }

    function currentLog() {
        return document.getElementById("chat-log") || chatArea;
    }

    function appendTyping() {
        const element = document.createElement("article");
        element.className = "message message-assistant is-typing";
        element.dataset.typing = "true";
        element.innerHTML = `
            <div class="message-avatar" aria-hidden="true">${iconSvg("sparkles", { size: 16 })}</div>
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
                <span class="chat-retry-icon" aria-hidden="true">·</span>
                <p>${escapeHtml(message)}</p>
            </div>
            ${
                retryable && conversationId && userMessageId
                    ? `<button class="button button-ghost button-small" type="button" data-retry-reply ${canUseApi() ? "" : "disabled"}>Retry</button>`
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
        if (!canUseApi()) {
            const cached = readCachedConversations();
            if (cached) {
                state.conversations = cached.conversations;
                state.conversationsFromCache = true;
            }
            renderConversationList();
            return;
        }

        const data = await api.get("/api/ai/conversations/?limit=200", { signal: ctx.signal });
        state.conversations = data.conversations || [];
        state.conversationsFromCache = false;
        writeCachedConversations(state.conversations);
        renderConversationList();
    }

    async function loadConversation(id, { silent = false } = {}) {
        state.activeId = id;
        renderConversationList();

        const cached = readCachedConversationMessages(id);

        if (cached && (!canUseApi() || !silent)) {
            renderConversationMessages(cached.conversation, cached.messages, {
                fromCache: !canUseApi(),
            });

            if (!canUseApi()) {
                return;
            }
        } else if (!canUseApi()) {
            state.activeUncachedOffline = true;
            chatArea.innerHTML = emptyState({
                icon: "✧",
                title: "Conversation not saved offline",
                message: isDeviceOffline()
                    ? "This conversation hasn't been opened on this device yet. Connect to the internet to load its history — you can still draft a message below."
                    : "Sheep's couldn't load this conversation right now. It will load automatically when the connection returns.",
                action: '<a class="button button-ghost" href="#/ai">Start a new draft</a>',
            });
            syncComposerAvailability();
            return;
        } else if (!silent) {
            chatArea.innerHTML = loadingView("Opening conversation…");
        }

        try {
            const [conversation, messages] = await Promise.all([
                api.get(`/api/ai/conversations/${id}`, { signal: ctx.signal }),
                api.get(`/api/ai/conversations/${id}/messages?limit=200`, { signal: ctx.signal }),
            ]);

            if (!ctx.isCurrent()) {
                return;
            }

            const convObj = conversation.conversation || { id, title: "Conversation" };
            const list = messages.messages || [];

            writeCachedConversationMessages(id, convObj, list);
            renderConversationMessages(convObj, list, { fromCache: false });
        } catch (error) {
            if (!ctx.isCurrent() || ctx.signal.aborted) {
                return;
            }

            if (error.status === 404) {
                removeCachedConversation(id);
                toast("That conversation no longer exists.", "warning");
                renderEmptyChat();
                return;
            }

            if (cached) {
                renderConversationMessages(cached.conversation, cached.messages, {
                    fromCache: true,
                });
                return;
            }

            if (["offline", "network", "timeout"].includes(error?.kind)) {
                state.activeUncachedOffline = true;
                chatArea.innerHTML = emptyState({
                    icon: "✧",
                    title: "Unable to load conversation right now",
                    message: "This conversation will load automatically once Sheep's reconnects. Your draft below is safe.",
                    action: '<button class="button button-ghost" type="button" data-retry>Try again</button>',
                });
                chatArea.querySelector("[data-retry]")?.addEventListener("click", () => loadConversation(id));
                syncComposerAvailability();
                return;
            }

            chatArea.innerHTML = errorView(
                friendlyError(error),
                '<button class="button button-primary" type="button" data-retry>Try again</button>',
            );

            chatArea.querySelector("[data-retry]")?.addEventListener("click", () => ctx.refresh());
        } finally {
            if (ctx.isCurrent()) {
                syncComposerAvailability();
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

        if (!canUseApi()) {
            syncComposerAvailability();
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

            state.activeMessages.push(response.assistant_message);
            writeCachedConversationMessages(
                conversationId,
                state.activeConversation,
                state.activeMessages,
            );
            refreshListQuietly();
        } catch (error) {
            typing.remove();

            if (error.status === 404) {
                removeCachedConversation(conversationId);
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
            syncComposerAvailability();
        }
    }

    async function sendMessage() {
        const text = input.value.trim();

        if (!text || state.sending) {
            return;
        }

        if (!canUseApi()) {
            persistCurrentDraft();
            syncComposerAvailability();
            return;
        }

        const draftConversationId = state.activeId;

        state.sending = true;
        setBusy(sendButton, true, "Sending…");
        input.disabled = true;
        clearRetryNotice();

        const failedDraft = text;
        input.value = "";
        autoResize();

        // Optimistic user bubble.
        const nowIso = new Date().toISOString();
        const wrapper = document.createElement("div");
        wrapper.innerHTML = userMessageHtml({ content: text, created_at: nowIso });
        const optimistic = wrapper.firstElementChild;
        optimistic.dataset.optimistic = "true";

        const empty = chatArea.querySelector(".chat-empty");

        if (empty) {
            chatArea.innerHTML = '<div class="chat-log" id="chat-log"></div>';
            state.activeMessages = [];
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
                state.activeConversation = created.conversation;
                state.conversations.unshift(created.conversation);
                writeCachedConversations(state.conversations);
                renderConversationList();

                window.history.replaceState(null, "", `#/ai/${conversationId}`);

                const log = document.getElementById("chat-log");

                if (log && !chatArea.querySelector(".chat-head")) {
                    log.insertAdjacentHTML(
                        "beforebegin",
                        `
                            <div class="chat-head">
                                <div class="chat-head-inner">
                                    <div class="chat-head-title">
                                        <span class="eyebrow">CONVERSATION</span>
                                        <h2>${escapeHtml(created.conversation.title)}</h2>
                                    </div>
                                    <button class="button button-ghost button-small" type="button" id="delete-conversation">
                                        ${iconSvg("trash", { size: 14 })}
                                        <span>Delete</span>
                                    </button>
                                </div>
                            </div>
                        `,
                    );
                    const deleteBtn = document.getElementById("delete-conversation");
                    if (deleteBtn) {
                        deleteBtn.onclick = () => deleteConversation(conversationId);
                    }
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
            clearAiDraft(draftConversationId);
            clearAiDraft(conversationId);

            const savedUserMsg = response.data || {
                id: response.data?.id || null,
                role: "user",
                content: text,
                created_at: nowIso,
            };

            if (savedUserMsg.id) {
                optimistic.dataset.messageId = String(savedUserMsg.id);
            }
            delete optimistic.dataset.optimistic;
            appendAssistant(response.assistant_message);

            state.activeMessages.push(savedUserMsg, response.assistant_message);
            writeCachedConversationMessages(
                conversationId,
                state.activeConversation || { id: conversationId, title: "Conversation" },
                state.activeMessages,
            );
            refreshListQuietly();
        } catch (error) {
            typing.remove();

            if (error?.userMessageId) {
                // User message was already persisted; keep it visible and let
                // the user retry AI generation without duplicating their turn.
                clearAiDraft(draftConversationId);
                clearAiDraft(conversationId);
                optimistic.dataset.messageId = String(error.userMessageId);
                delete optimistic.dataset.optimistic;

                state.activeMessages.push({
                    id: error.userMessageId,
                    role: "user",
                    content: text,
                    created_at: nowIso,
                });
                writeCachedConversationMessages(
                    error.conversationId || conversationId,
                    state.activeConversation || { id: conversationId, title: "Conversation" },
                    state.activeMessages,
                );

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
                    persistCurrentDraft();
                }

                if (error.status === 404) {
                    removeCachedConversation(conversationId);
                    toast("That conversation no longer exists. Starting a new one.", "warning");
                    state.activeId = null;
                    ctx.navigate("#/ai");
                } else if (!["offline", "network", "timeout"].includes(error?.kind)) {
                    toast(friendlyError(error), "warning");
                }
            }
        } finally {
            state.sending = false;
            setBusy(sendButton, false);
            syncComposerAvailability();
            if (!input.disabled) {
                input.focus();
            }
        }
    }

    async function deleteConversation(id) {
        if (!canUseApi()) {
            syncComposerAvailability();
            return;
        }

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
            removeCachedConversation(id);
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
            if (!["offline", "network", "timeout"].includes(error?.kind)) {
                toast(friendlyError(error), "warning");
            }
            syncComposerAvailability();
        }
    }

    const startNewChat = () => {
        persistCurrentDraft();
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
            if (canUseApi() && !state.sending) {
                composer.requestSubmit();
            } else {
                persistCurrentDraft();
                syncComposerAvailability();
            }
        }
    });

    input.addEventListener("input", () => {
        autoResize();
        persistCurrentDraft();
    });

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

        if (event.target.closest(".conversation-open")) {
            persistCurrentDraft();
            if (state.drawerOpen) {
                setDrawerState(false, { returnFocus: true });
            }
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

    chatArea.onclick = (event) => {
        const suggestion = event.target.closest("[data-suggestion]");

        if (suggestion) {
            input.value = suggestion.dataset.suggestion;
            autoResize();
            persistCurrentDraft();
            input.focus();
        }
    };

    const unsubscribe = subscribeConnectivity((info) => {
        if (!ctx.isCurrent()) {
            return;
        }

        syncComposerAvailability();
        renderConversationList();

        if (info.canUseApi) {
            refreshListQuietly();

            if (state.activeId && (state.activeUncachedOffline || state.activeFromCache)) {
                loadConversation(state.activeId, { silent: !state.activeUncachedOffline });
            }
        }
    });

    const cleanup = () => {
        persistCurrentDraft();
        unsubscribe();
        document.removeEventListener("keydown", handleDrawerKeydown);

        if (typeof mobileDrawerQuery.removeEventListener === "function") {
            mobileDrawerQuery.removeEventListener("change", handleMobileDrawerChange);
        } else {
            mobileDrawerQuery.removeListener(handleMobileDrawerChange);
        }

        document.body.classList.remove("ai-drawer-open");
    };

    // Hydrate sidebar immediately from cache if available.
    const cachedList = readCachedConversations();
    if (cachedList) {
        state.conversations = cachedList.conversations;
        state.conversationsFromCache = true;
        renderConversationList();
    }

    // Restore unsent draft (or incoming ?draft= passage link) immediately.
    const storedDraft = readAiDraft(requestedId);
    const restoredDraft = initialDraft || storedDraft;
    if (restoredDraft) {
        input.value = restoredDraft;
        autoResize();
        if (initialDraft) {
            writeAiDraft(requestedId, initialDraft);
        }
    }

    syncComposerAvailability();

    if (canUseApi()) {
        try {
            await refreshConversationList();
        } catch (error) {
            if (!state.conversations.length) {
                listElement.innerHTML = `<p class="conversation-empty">${escapeHtml(friendlyError(error))}</p>`;
            }
        }
    } else if (!cachedList) {
        renderConversationList();
    }

    if (!ctx.isCurrent()) {
        cleanup();
        return;
    }

    if (requestedId) {
        await loadConversation(requestedId);
    } else {
        renderEmptyChat();
    }

    syncComposerAvailability();

    if (restoredDraft || !input.disabled) {
        if (initialDraft) {
            input.focus();
        }
    }

    return cleanup;
}
