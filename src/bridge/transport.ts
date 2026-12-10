/**
 * WebBridge — the central coordinator between the eca-webview and
 * the ECA remote server.
 *
 * Data flow:
 *   Inbound:  Server → SSE → WebBridge → window.postMessage → Webview
 *   Outbound: Webview → CustomEvent/transport → WebBridge → REST API → Server
 *
 * Responsibilities:
 * - Establish SSE connection and wait for session:connected
 * - Translate SSE events into webview dispatch calls
 * - Route outbound webview messages to REST API calls
 * - Restore chat state on initial connection
 *
 * Heavy logic is delegated to:
 * - chat-restore.ts: message format conversion
 * - outbound-handler.ts: REST API call routing
 */

import { EcaRemoteApi } from './api';
import {
  splitCallIds,
  chatToPendingQuestions,
  chatToRestoreEvents,
  messagesToRestoreEvents,
  type RestoreEvent,
} from './chat-restore';
import { messageCache } from './message-cache';
import { handleOutbound, type OutboundContext } from './outbound-handler';
import { SSEClient, type SSEEvent } from './sse';
import type { Protocol } from './utils';
import type {
  ActionErrorCallback,
  ChatEntry,
  ChatHistoryMeta,
  ChatListChangeCallback,
  ChatSummary,
  MCPServerUpdatedParams,
  ReconnectionCallback,
  ReconnectionState,
  SessionConfig,
  SessionState,
  SSEChatStatusPayload,
  SSESessionConnectedPayload,
  SSESessionMessagePayload,
  SSETrustUpdatedPayload,
  StoredMessage,
  TrustChangeCallback,
  WorkspaceFolder,
} from './types';

/** Timeout for the initial SSE handshake (session:connected). */
const SSE_CONNECT_TIMEOUT_MS = 15_000;

/** Base delay between reconnection attempts (exponential backoff). */
const RECONNECT_BASE_DELAY_MS = 1_000;
/** Maximum delay between reconnection attempts. */
const RECONNECT_MAX_DELAY_MS = 15_000;
/** Maximum number of reconnection attempts before giving up (~5 min with backoff). */
const MAX_RECONNECT_ATTEMPTS = 30;

/**
 * Messages a chat opens with (its newest). Older ones are paged in by the
 * webview as the reader scrolls up (`chat/history`), so a long chat no
 * longer loads, converts and renders its whole history at once. Same page
 * size as the webview asks for.
 */
const HISTORY_PAGE = 50;

/** Longest streamed tokens wait for a frame before going anyway (see `dispatch`). */
const HELD_CONTENT_MAX_MS = 100;

export class WebBridge {
  private api: EcaRemoteApi;
  private host: string;
  private sse: SSEClient | null = null;
  private sessionState: SessionState | null = null;
  private connected = false;
  private currentChatId: string | null = null;
  private outboundListener: ((e: Event) => void) | null = null;
  private mcpServers: MCPServerUpdatedParams[] = [];

  // --- Reconnection state ---
  private reconnecting = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private onReconnectionChange: ReconnectionCallback | null = null;
  private reconnectedListeners = new Set<() => void>();
  /** Set to true once the bridge has successfully connected at least once. */
  private hasConnectedOnce = false;

  /**
   * Lightweight chat index exposed to the React shell for the sidebar.
   * Kept in sync as chat events flow through the bridge.
   */
  private chatEntries: ChatEntry[] = [];

  /** Callback invoked whenever the chat list or selection changes. */
  private onChatListChange: ChatListChangeCallback | null = null;

  /** Callback invoked whenever trust mode changes. */
  private onTrustChange: TrustChangeCallback | null = null;

  /** Callback invoked when the server answers a user action with an error. */
  private onActionError: ActionErrorCallback | null = null;

  /**
   * IDs of chats whose messages (their newest page, older ones are paged in
   * by the webview) have been fetched from the REST API and dispatched to
   * the webview. Used to avoid redundant loads when switching back to a
   * previously viewed chat.
   *
   * Note: chats that only received live SSE events (e.g. a running chat that
   * started streaming before the user opened it) are NOT in this set — they
   * need a full REST fetch to load the earlier messages.
   */
  private loadedChatIds = new Set<string>();

  /**
   * Per chat, by the cursor of the page before: the tool calls a batch
   * restored with their result because its edge split them (see
   * `messagesToRestoreEvents`). That older page holds the calls themselves
   * and must not restore them again. Keyed by cursor (stable while the
   * history is) so a page answered across a reload still finds its own.
   */
  private shownCalls = new Map<string, Map<string, Set<string>>>();

  /** Chats being opened: their events wait for the snapshot (`LOADING_QUEUED_EVENTS`). */
  private loadingChatIds = new Set<string>();

  /** The load in flight of each chat being opened, shared by its callers. */
  private chatLoads = new Map<string, Promise<boolean | 'not_found' | 'error'>>();

  /** Counts `session:connected`: a load of a previous connection is dropped. */
  private connection = 0;

  /**
   * Bumped when a reconnect or a retry reloads the chats: a load started
   * before it answers stale data, so it shows nothing (see `fetchAndRestoreChat`).
   */
  private loadGeneration = 0;

  /**
   * True after `disconnect()` has been called. Checked after every async
   * boundary in `connect()` so that orphaned bridges (e.g. from React
   * StrictMode mount-unmount-mount) abort instead of opening a second
   * SSE connection.
   */
  private disposed = false;

  /**
   * True while the bridge is restoring chat state from the server.
   * During this window, all chat-mutating SSE events are queued and
   * replayed after restoration completes to prevent duplicates and
   * state corruption (e.g. a `chat:deleted` arriving mid-restore
   * could remove a chat being actively restored).
   */
  private restoring = false;

  /**
   * SSE events queued while restoring or lazily loading a chat. These are replayed
   * in order after loading completes via `flushRestoreQueue()`.
   */
  private restoreQueue: SSEEvent[] = [];

  /**
   * Counter for automatic restore retries (on transient failures).
   * Prevents unbounded retry loops when the server is persistently
   * unreachable. Reset to 0 on successful chat load.
   */
  private restoreRetryCount = 0;
  private static readonly MAX_RESTORE_RETRIES = 3;

  /**
   * True after `dispatchInitialState()` has executed once.  Prevents
   * React StrictMode's double `webview/ready` from restoring the same
   * chat state twice.
   */
  private initialStateDispatched = false;

  /**
   * Chat IDs known to belong to subagents. These are excluded from
   * the sidebar to avoid cluttering the chat list with internal
   * agent-spawned conversations.
   */
  private subagentChatIds = new Set<string>();

  /**
   * The preferred chat ID to restore on connect. When set (e.g. from
   * persisted storage), `restoreChats()` will select this chat instead
   * of the most recent one — giving the user continuity across sessions.
   */
  private preferredChatId: string | null = null;

  constructor(host: string, password: string, protocol?: Protocol, lastChatId?: string) {
    this.host = host;
    this.api = new EcaRemoteApi(host, password, protocol);
    this.preferredChatId = lastChatId ?? null;
  }

  // ---------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------

  async connect(): Promise<void> {
    await this.api.health();
    if (this.disposed) return;

    await this.connectSSE();
    if (this.disposed) return;

    // Note: hasConnectedOnce is set inside the SSE session:connected callback
    // (before this promise resolves) to prevent a race where an immediate SSE
    // disconnect between resolve() and here would dispatch 'Stopped'.
    this.registerOutboundHandler();
    this.registerTransport();
  }

  disconnect(): void {
    this.disposed = true;
    this.connected = false;
    this.cleanUpReconnect();
    this.restoreQueue = [];
    this.sse?.disconnect();
    this.sse = null;
    window.__ecaWebTransport = undefined;

    if (this.outboundListener) {
      window.removeEventListener('eca-web-send', this.outboundListener);
      this.outboundListener = null;
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** Whether the bridge is currently attempting to reconnect. */
  isReconnecting(): boolean {
    return this.reconnecting;
  }

  /** Register a callback for reconnection state changes. */
  onReconnection(cb: ReconnectionCallback): void {
    this.onReconnectionChange = cb;
  }

  // ---------------------------------------------------------------------------
  // Auto-reconnection
  // ---------------------------------------------------------------------------

  /**
   * Attempt to re-establish the SSE connection with exponential backoff.
   *
   * Called automatically when an established SSE connection drops
   * (heartbeat timeout, stream end, network error). Does NOT fire for
   * initial connection failures — those are surfaced to the caller of
   * `connect()` directly.
   *
   * During reconnection the webview stays mounted with its full chat
   * history; only the live SSE stream is re-opened.
   */
  private scheduleReconnect(): void {
    if (this.disposed || this.reconnecting) return;
    this.reconnecting = true;
    this.reconnectAttempt = 0;
    this.attemptReconnect();
  }

  private attemptReconnect(): void {
    if (this.disposed) {
      this.cleanUpReconnect();
      return;
    }

    // Give up after too many attempts
    if (this.reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      console.warn(`[Bridge] Giving up after ${this.reconnectAttempt} reconnect attempts`);
      this.reconnecting = false;
      this.notifyReconnection({
        status: 'failed',
        attempt: this.reconnectAttempt,
        retryNow: () => this.retryNow(),
      });
      return;
    }

    this.reconnectAttempt++;
    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempt - 1),
      RECONNECT_MAX_DELAY_MS,
    );

    console.log(
      `[Bridge] Reconnect attempt #${this.reconnectAttempt} in ${delay}ms`,
    );

    this.notifyReconnection({
      status: 'reconnecting',
      attempt: this.reconnectAttempt,
      nextRetryMs: delay,
      retryNow: () => this.retryNow(),
    });

    this.reconnectTimer = setTimeout(async () => {
      if (this.disposed) {
        this.cleanUpReconnect();
        return;
      }

      try {
        // Quick health check first — fail fast if server is unreachable
        await this.api.health();
        if (this.disposed) return;

        // Re-open SSE
        await this.reconnectSSE();
        if (this.disposed) return;

        // Success!
        console.log(`[Bridge] Reconnected after ${this.reconnectAttempt} attempt(s)`);
        this.reconnecting = false;
        this.reconnectAttempt = 0;

        // Re-sync server state with the webview
        await this.syncAfterReconnect();

        this.notifyReconnection({
          status: 'reconnected',
          attempt: this.reconnectAttempt,
        });
      } catch (err) {
        console.warn('[Bridge] Reconnect attempt failed:', err);
        if (!this.disposed) {
          this.attemptReconnect();
        }
      }
    }, delay);
  }

  /**
   * Manually trigger a reconnection attempt (e.g. from a "Retry Now" button).
   *
   * Performs health check + SSE reconnect IMMEDIATELY (no per-attempt delay)
   * so the user sees instant feedback. If it fails, falls back to the
   * scheduled exponential-backoff loop.
   */
  retryNow(): void {
    if (this.disposed) return;

    // Clear any pending scheduled retry
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.reconnectAttempt = 1;
    this.reconnecting = true;

    // Show "reconnecting now" with no countdown — we are acting this very tick.
    this.notifyReconnection({
      status: 'reconnecting',
      attempt: this.reconnectAttempt,
      retryNow: () => this.retryNow(),
    });

    void (async () => {
      try {
        await this.api.health();
        if (this.disposed) return;

        await this.reconnectSSE();
        if (this.disposed) return;

        console.log('[Bridge] Reconnected via Retry Now');
        this.reconnecting = false;
        this.reconnectAttempt = 0;

        await this.syncAfterReconnect();

        this.notifyReconnection({
          status: 'reconnected',
          attempt: 0,
        });
      } catch (err) {
        console.warn('[Bridge] Retry Now failed, falling back to scheduled reconnect:', err);
        if (!this.disposed) {
          // Reset to 0 so attemptReconnect's first scheduled try is attempt #1
          this.reconnectAttempt = 0;
          this.attemptReconnect();
        }
      }
    })();
  }

  /**
   * Re-open the SSE stream (without the full connect() ceremony).
   * Rejects if the handshake times out or the connection fails.
   *
   * The handshake is considered successful as soon as the FIRST event of any
   * kind arrives on the new stream — not just `session:connected`. The server
   * does not always re-emit `session:connected` on a fresh /events connection
   * for an already-known session; if we waited only for that, live data could
   * stream through `handleSSEEvent` (so chat appears to be working) while the
   * promise never resolved and the "Connection lost" banner stuck forever.
   */
  private reconnectSSE(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let resolved = false;
      const timeout = setTimeout(() => {
        if (!resolved) reject(new Error('SSE reconnect timeout'));
      }, SSE_CONNECT_TIMEOUT_MS);

      // Disconnect old SSE if it still exists
      this.sse?.disconnect();

      this.sse = new SSEClient(
        this.api.sseUrl(),
        this.api.authPassword,
        (event) => {
          // First event on the new stream — promote to "connected" and resolve.
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            this.connected = true;
            resolve();
          }

          if (event.event === 'session:connected') {
            this.handleSessionConnected(event);
          } else {
            this.handleSSEEvent(event);
          }
        },
        (error) => {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeout);
            reject(error);
          } else {
            console.error('[Bridge] SSE error:', error);
          }
        },
        () => {
          console.warn('[Bridge] SSE disconnected (reconnect path)');
          this.connected = false;
          // Don't dispatch 'Stopped' here — preserve chat state in the webview.
          // The reconnection overlay communicates connection status to the user.
          if (!this.disposed) {
            this.scheduleReconnect();
          }
        },
      );

      this.sse.connect().catch((err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          reject(err);
        }
      });
    });
  }

  /**
   * After a successful reconnect, refresh session config, re-sync chats,
   * and re-dispatch a "Running" status so the webview knows the server is back.
   *
   * Unlike the initial `dispatchInitialState()`, this does NOT reset the
   * webview entirely — it preserves the current chat view and incrementally
   * updates it with the latest server state.
   */
  private async syncAfterReconnect(): Promise<void> {
    if (!this.sessionState) return;

    // Re-dispatch workspace and config in case the server restarted
    if (this.sessionState.workspaceFolders) {
      this.dispatch('server/setWorkspaceFolders', this.sessionState.workspaceFolders);
    }
    if (this.sessionState.config) {
      this.dispatch('config/updated', this.sessionState.config);
    }
    if (this.sessionState.mcpServers) {
      this.mcpServers = [...this.sessionState.mcpServers];
      this.dispatch('tool/serversUpdated', this.mcpServers);
    }
    this.dispatch('server/setTrust', this.sessionState.trust ?? false);

    // Ensure the webview knows the server is running before we re-sync chats,
    // so the UI is responsive while messages are being restored.
    this.dispatch('server/statusChanged', 'Running');

    // Re-sync chats: clear loaded state so chats are re-fetched with latest
    // server data. Messages that arrived during the disconnect gap will be
    // picked up by the REST fetch. The restoring flag prevents live SSE events
    // from racing with the restore.
    // The chat the user is viewing is the one reloaded, and stays selected.
    const viewedChatId = this.currentChatId;
    this.restoring = true;
    try {
      this.loadedChatIds.clear();
      // A load from before the gap must not stand in for a fresh one.
      this.chatLoads.clear();
      this.loadGeneration++;
      await this.restoreChats(viewedChatId);
    } catch (err) {
      console.error('[Bridge] Failed to re-sync chats after reconnect:', err);
    } finally {
      this.restoring = false;
      this.flushRestoreQueue();
    }
  }

  private notifyReconnection(state: ReconnectionState): void {
    this.onReconnectionChange?.(state);
    if (state.status === 'reconnected') this.reconnectedListeners.forEach((listener) => listener());
  }

  /**
   * Calls `listener` each time the bridge reconnects; returns how to stop.
   * Unlike onReconnection (RemoteSession's banner), any number can listen.
   */
  onReconnected(listener: () => void): () => void {
    this.reconnectedListeners.add(listener);
    return () => { this.reconnectedListeners.delete(listener); };
  }

  private cleanUpReconnect(): void {
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Chat list API (for the sidebar)
  // ---------------------------------------------------------------------------

  /** Register a listener for chat list changes (used by the sidebar). */
  onChatListChanged(cb: ChatListChangeCallback): void {
    this.onChatListChange = cb;
    // Immediately fire with current state
    cb([...this.chatEntries], this.currentChatId);
  }

  /** Get the current chat entries snapshot. */
  getChatEntries(): ChatEntry[] {
    return [...this.chatEntries];
  }

  /** Get the currently selected chat ID. */
  getSelectedChatId(): string | null {
    return this.currentChatId;
  }

  /** Get the workspace folders from the current session (may be plain path strings). */
  getWorkspaceFolders(): (WorkspaceFolder | string)[] {
    return (this.sessionState?.workspaceFolders as (WorkspaceFolder | string)[] | undefined) ?? [];
  }

  /** Select a chat by ID — dispatches to the webview, loads messages if needed. */
  async selectChat(chatId: string): Promise<void> {
    this.currentChatId = chatId;

    const alreadyLoaded = this.loadedChatIds.has(chatId);
    if (alreadyLoaded) {
      // Chat already exists in webview Redux — just switch to it.
      this.dispatch('chat/selectChat', chatId);
    } else {
      // Fetch and dispatch content events.
      const result = await this.loadChatMessages(chatId);

      if (result === 'not_found') {
        // Chat was deleted on the server — remove stale sidebar entry.
        this.removeChatEntry(chatId);
        this.currentChatId = null;
      } else if (!this.chatEntries.some((e) => e.id === chatId)) {
        // Deleted while opening (its queued chat:deleted replayed after the
        // snapshot): nothing to show.
        if (this.currentChatId === chatId) this.currentChatId = null;
      } else if (this.currentChatId === chatId) {
        // Switch to the chat, unless the user picked another one meanwhile.
        // The restored content selects only a chat new to the webview, not
        // one it already has from live events (a fork, another client's
        // chat). After a transient failure, this keeps the sidebar
        // selection consistent: the webview shows the chat even if empty,
        // and a future retry can populate it.
        this.dispatch('chat/selectChat', chatId);
      }
    }

    this.notifyChatListChange();
  }

  /** Create a new chat — dispatches to the webview. */
  newChat(): void {
    this.dispatch('chat/createNewChat', undefined);
  }

  /**
   * Clear a chat's message history while keeping the chat itself.
   *
   * Calls the REST endpoint and mirrors the `chat:cleared` SSE handler
   * locally for an immediate UI update — the server's SSE echo (if any)
   * is idempotent.
   */
  async clearChatHistory(chatId: string): Promise<void> {
    try {
      await this.api.clearChat(chatId);
    } catch (err) {
      console.error('[Bridge] Failed to clear chat history:', err);
      return;
    }
    this.dispatch('chat/cleared', { chatId, messages: true });
    this.loadedChatIds.delete(chatId);
    messageCache.invalidate(this.host, chatId);
  }

  /**
   * Close (delete) a chat on the server. Mirrors eca-vscode: the chat is
   * removed entirely via `DELETE /chats/:id` with no confirmation prompt.
   *
   * When the closed chat is the active one, selection advances to the most
   * recent remaining chat (or a fresh chat if none remain) so the webview
   * doesn't keep showing the deleted chat. Local cleanup mirrors the
   * `chat:deleted` SSE handler; the server's SSE echo (if any) is idempotent.
   */
  async closeChat(chatId: string): Promise<void> {
    try {
      await this.api.deleteChat(chatId);
    } catch (err) {
      console.error('[Bridge] Failed to close chat:', err);
      return;
    }

    // If the active chat is being closed, switch away first so the webview
    // doesn't keep rendering a chat that no longer exists.
    if (this.currentChatId === chatId) {
      const next = [...this.chatEntries].reverse().find((e) => e.id !== chatId);
      if (next) {
        await this.selectChat(next.id);
      } else {
        this.currentChatId = null;
        this.newChat();
      }
    }

    this.dispatch('chat/deleted', chatId);
    this.removeChatEntry(chatId);
    this.loadedChatIds.delete(chatId);
    messageCache.invalidate(this.host, chatId);
    this.notifyChatListChange();
  }



  // ---------------------------------------------------------------------------
  // Trust API (for the shell layer)
  // ---------------------------------------------------------------------------

  /** Register a listener for trust state changes. */
  onTrustChanged(cb: TrustChangeCallback): void {
    this.onTrustChange = cb;
    // Immediately fire with current state
    cb(this.sessionState?.trust ?? false);
  }

  /**
   * Register a listener for user actions the server answered with an error
   * (e.g. an MCP action while ECA's MCP module is disabled), so the shell
   * can tell the user instead of the action silently doing nothing.
   */
  onActionErrored(cb: ActionErrorCallback): void {
    this.onActionError = cb;
  }

  /** Shows the user why an action of the shell (not the webview) failed, as the webview's. */
  reportActionError(message: string): void {
    this.onActionError?.(message);
  }

  /**
   * The chat to open once connected, instead of the one given to the
   * constructor (a notification was clicked meanwhile). Applies to the next
   * restore of the chats: on connect, and on reconnect.
   */
  setPreferredChat(chatId: string): void {
    this.preferredChatId = chatId;
  }

  /** Get the current trust mode. */
  getTrust(): boolean {
    return this.sessionState?.trust ?? false;
  }

  /** Toggle trust mode — calls the REST API and lets the SSE event confirm the change. */
  async toggleTrust(): Promise<void> {
    const newTrust = !(this.sessionState?.trust ?? false);
    try {
      await this.api.setTrust(newTrust);
    } catch (err) {
      console.error('[Bridge] Failed to toggle trust:', err);
    }
  }

  // ---------------------------------------------------------------------------
  // SSE connection
  // ---------------------------------------------------------------------------

  /**
   * Open the SSE stream and wait for the initial session:connected event.
   * Rejects if the connection fails or times out.
   */
  private connectSSE(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('SSE connection timeout')),
        SSE_CONNECT_TIMEOUT_MS,
      );

      this.sse = new SSEClient(
        this.api.sseUrl(),
        this.api.authPassword,
        (event) => {
          if (event.event === 'session:connected' && !this.connected) {
            clearTimeout(timeout);
            this.handleSessionConnected(event);
            // Mark as connected-once BEFORE resolving so the disconnect
            // handler (which can fire at any time) never sees a half-state
            // where connected=true but hasConnectedOnce=false — that gap
            // would cause a spurious 'Stopped' dispatch that clears chats.
            this.hasConnectedOnce = true;
            this.connected = true;
            resolve();
          } else {
            this.handleSSEEvent(event);
          }
        },
        (error) => {
          if (!this.connected) {
            clearTimeout(timeout);
            reject(error);
          } else {
            console.error('[Bridge] SSE error:', error);
          }
        },
        () => {
          console.warn('[Bridge] SSE disconnected');
          this.connected = false;

          // Auto-reconnect if this was a previously-established connection.
          // Don't dispatch 'Stopped' during reconnection — this preserves the
          // webview's chat state (the 'Stopped' status clears all chats in Redux).
          // The reconnection overlay communicates the connection status to the user.
          if (this.hasConnectedOnce && !this.disposed) {
            this.scheduleReconnect();
          } else {
            // Terminal disconnect (initial failure or disposed) — clear state
            this.dispatch('server/statusChanged', 'Stopped');
          }
        },
      );

      this.sse.connect().catch((err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // SSE event handling
  // ---------------------------------------------------------------------------

  private handleSessionConnected(event: SSEEvent): void {
    // History cached before this connection cannot tell us which questions are
    // still pending. Invalidate all chats for this host, including lazy loads.
    messageCache.invalidateAll(this.host);
    // Events queued and chats being opened on a previous connection predate
    // the snapshots this one restores from: replayed on them, the events would
    // apply twice or go stale, and those loads miss what came in between.
    this.restoreQueue = [];
    this.chatLoads.clear();
    this.loadingChatIds.clear();
    this.connection++;
    try {
      const data: SSESessionConnectedPayload = JSON.parse(event.data);
      this.sessionState = {
        workspaceFolders: data.workspaceFolders,
        models: data.models,
        agents: data.agents,
        mcpServers: data.mcpServers,
        chats: data.chats,
        config: this.buildSessionConfig(data),
        trust: data.trust ?? false,
        dictationSupported: Array.isArray(data.transcription?.providers),
      };
    } catch (err) {
      console.error('[Bridge] Failed to parse session:connected', err);
      // Build a minimal sessionState so dispatchInitialState() doesn't
      // bail out entirely. Without this, a parse failure leaves the webview
      // stuck on "Waiting for server to start" with no indication of error.
      this.sessionState = {
        chats: [],
        config: { chat: { models: [], agents: [], welcomeMessage: 'Welcome to ECA Web', variants: [], selectedVariant: null } },
        trust: false,
      };
    }
  }

  /** SSE event types that mutate chat state and must be queued during restore. */
  private static readonly RESTORE_QUEUED_EVENTS = new Set([
    'chat:content-received',
    'chat:status-changed',
    'chat:cleared',
    'chat:deleted',
    'chat:opened',
    'chat:ask-question',
  ]);

  /**
   * SSE event types queued, for the chat they're about, while it's being
   * opened (`loadingChatIds`), and replayed after its snapshot: dispatched
   * before, the snapshot would wipe what they added (`chat/cleared`), or an
   * older one put back what they changed, e.g. leave a call that ran stuck
   * waiting on approval. Events of its subagents (`parentChatId`) wait too,
   * as they show in its tool calls. Events of other chats still flow live.
   *
   * Trade-off: events queued between the open and the server reading the
   * snapshot are applied on top of it, so a text delta the snapshot already
   * has can show twice (a narrow window; tool-call events converge by id).
   * An exact fix needs a cursor from the server telling what it contains.
   */
  private static readonly LOADING_QUEUED_EVENTS = new Set([
    'chat:content-received',
    'chat:status-changed',
    'chat:cleared',
    'chat:deleted',
    'chat:ask-question',
  ]);

  /** @param replayed The event was queued, and is replayed by `flushRestoreQueue()`. */
  private handleSSEEvent(event: SSEEvent, replayed = false): void {
    if (this.disposed) return;

    // Queue all chat-mutating events while restoring to prevent duplicates,
    // ghost chats from `chat:status-changed`, and state corruption from
    // `chat:cleared`/`chat:deleted` arriving mid-restore. Queued events
    // are replayed in order after restoration completes.
    if (this.restoring && WebBridge.RESTORE_QUEUED_EVENTS.has(event.event)) {
      this.restoreQueue.push(event);
      return;
    }

    try {
      const data = JSON.parse(event.data);

      if (WebBridge.LOADING_QUEUED_EVENTS.has(event.event)
        && (this.loadingChatIds.has(data?.chatId) || this.loadingChatIds.has(data?.parentChatId))) {
        this.restoreQueue.push(event);
        return;
      }

      switch (event.event) {
        case 'chat:content-received':
          // The webview ignores a run of a call it doesn't have: one prepared
          // before a restore or an opening began (its prepare then wiped by
          // the snapshot), which waited only after the snapshot was read. A
          // prepare first creates it. Only for queued runs: the prepare
          // replaces a call the webview has (its outputs, subagent messages),
          // which a live run, always right after its prepares, never meets.
          if (replayed && data.content?.type === 'toolCallRun') {
            const { id, name, origin, server, summary, details, manualApproval } = data.content;
            this.dispatch('chat/contentReceived', {
              ...data,
              content: { type: 'toolCallPrepare', id, name, origin, server, summary, details, manualApproval, argumentsText: '' },
            });
          }
          this.dispatch('chat/contentReceived', data);

          // Track subagent chat IDs so they never appear in the sidebar.
          if (data.parentChatId && data.chatId) {
            this.subagentChatIds.add(data.chatId);
          }

          // Track new chats and title updates for the sidebar.
          // Skip subagent chats — they render inside the parent chat's tool call.
          // Note: we do NOT add to loadedChatIds here — live SSE events only
          // carry new content, not the full history. A full REST fetch is needed
          // when the user selects this chat to load earlier messages.
          if (data.chatId && !this.subagentChatIds.has(data.chatId)) {
            // Only a new chat or a new title changes the sidebar: notifying
            // per streamed token re-rendered the whole app (sidebar and
            // webview) for every token, a big cost on phones.
            let listChanged = this.upsertChatEntry(data.chatId, {});
            if (data.content?.type === 'metadata' && data.content?.title) {
              listChanged = this.upsertChatEntry(data.chatId, { title: data.content.title }) || listChanged;
            }
            if (listChanged) this.notifyChatListChange();

            // Keep the message cache incrementally updated so that reconnects
            // and tab switches can restore from cache without a full REST fetch.
            // We invalidate the cache entry so the next load gets fresh data,
            // since SSE events don't carry the full StoredMessage format.
            messageCache.invalidate(this.host, data.chatId);
          }
          break;

        case 'chat:cleared':
          this.dispatch('chat/cleared', { chatId: data.chatId, messages: true });
          this.loadedChatIds.delete(data.chatId);
          messageCache.invalidate(this.host, data.chatId);
          break;

        case 'chat:deleted':
          this.dispatch('chat/deleted', data.chatId);
          this.removeChatEntry(data.chatId);
          this.loadedChatIds.delete(data.chatId);
          this.shownCalls.delete(data.chatId);
          messageCache.invalidate(this.host, data.chatId);
          this.notifyChatListChange();
          break;

        case 'chat:opened':
          this.dispatch('chat/opened', data);
          this.upsertChatEntry(data.chatId, { title: data.title });
          this.notifyChatListChange();
          break;

        case 'chat:status-changed': {
          const status = data as SSEChatStatusPayload;
          // Only update sidebar for non-subagent chats
          if (!this.subagentChatIds.has(status.chatId)) {
            this.upsertChatEntry(status.chatId, { status: status.status });
            this.notifyChatListChange();
          }
          if (status.status === 'idle') {
            this.dispatch('chat/contentReceived', {
              chatId: status.chatId,
              role: 'system',
              content: { type: 'progress', state: 'finished' },
            });
          } else if (status.status === 'running') {
            this.dispatch('chat/contentReceived', {
              chatId: status.chatId,
              role: 'system',
              content: { type: 'progress', state: 'running', text: 'Running...' },
            });
          }
          break;
        }

        case 'config:updated':
          this.dispatch('config/updated', data);
          break;

        case 'tool:server-updated':
          this.upsertMcpServer(data as MCPServerUpdatedParams);
          break;

        case 'session:message': {
          const msg = data as SSESessionMessagePayload;
          console.log(`[ECA ${msg.type}]`, msg.message);
          break;
        }

        case 'trust:updated': {
          const trustData = data as SSETrustUpdatedPayload;
          if (this.sessionState) {
            this.sessionState.trust = trustData.trust;
          }
          this.dispatch('server/setTrust', trustData.trust);
          this.onTrustChange?.(trustData.trust);
          break;
        }

        case 'chat:ask-question':
          messageCache.invalidate(this.host, data.chatId);
          this.dispatch('chat/askQuestion', data);
          break;

        case 'jobs:updated':
          this.dispatch('jobs/updated', data);
          break;

        case 'session:disconnecting':
          console.warn('[Bridge] Server shutting down:', data.reason);
          this.dispatch('server/statusChanged', 'Stopped');
          break;
      }
    } catch (err) {
      console.error('[Bridge] Failed to handle SSE event:', event.event, err);
    }
  }

  // ---------------------------------------------------------------------------
  // Initial state dispatch (on webview/ready)
  // ---------------------------------------------------------------------------

  private async dispatchInitialState(): Promise<void> {
    if (this.initialStateDispatched) return;
    if (!this.sessionState) {
      console.error('[Bridge] Cannot dispatch initial state — session:connected was not received or failed to parse');
      return;
    }
    this.initialStateDispatched = true;

    this.restoring = true;
    try {
      if (this.sessionState.workspaceFolders) {
        this.dispatch('server/setWorkspaceFolders', this.sessionState.workspaceFolders);
      }

      if (this.sessionState.config) {
        this.dispatch('config/updated', this.sessionState.config);
      }

      if (this.sessionState.mcpServers) {
        this.mcpServers = [...this.sessionState.mcpServers];
        this.dispatch('tool/serversUpdated', this.mcpServers);
      }

      // Sync trust mode from server state
      this.dispatch('server/setTrust', this.sessionState.trust ?? false);

      // Mark the server as running BEFORE restoring chats so the webview
      // renders the chat UI immediately. Messages will populate into the
      // already-visible interface — much better UX than blocking on
      // "Waiting for server to start" during a multi-second restore.
      this.dispatch('server/statusChanged', 'Running');

      await this.restoreChats();
    } finally {
      this.restoring = false;
      this.flushRestoreQueue();
    }
  }

  // ---------------------------------------------------------------------------
  // Chat restoration (lazy-load)
  // ---------------------------------------------------------------------------

  /**
   * Populate the sidebar with chat summaries from session:connected (or REST
   * fallback). Messages are NOT loaded here — they are fetched on demand when
   * the user selects a chat via `loadChatMessages()`.
   *
   * All chats returned by the server are shown in the sidebar — the server
   * is the authority on which chats are valid.
   *
   * @param viewedChatId The chat the user is viewing when re-syncing
   *        (reconnect, retry): loaded first, so it is the one refreshed and
   *        stays selected, before the preferred chat of the previous session.
   */
  private async restoreChats(viewedChatId: string | null = null): Promise<void> {
    let summaries: ChatSummary[] | undefined = this.sessionState?.chats;

    // Fallback: fetch summaries from REST if session:connected had none.
    // Retries once after a short delay to handle post-refresh network churn.
    if (!summaries?.length) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          summaries = await this.api.chats();
          break;
        } catch (err) {
          if (attempt < 2) {
            console.warn('[Bridge] Failed to fetch chat list, retrying in 500ms...', err);
            await new Promise((r) => setTimeout(r, 500));
          } else {
            console.error('[Bridge] Failed to fetch chat list after retries:', err);
            return;
          }
        }
      }
    }

    if (!summaries?.length) return;

    // Exclude subagent chats — they are rendered inside their parent chat's
    // tool call card, not as standalone sidebar entries.
    summaries = summaries.filter((s) => {
      if (s.parentChatId) {
        this.subagentChatIds.add(s.id);
        return false;
      }
      return true;
    });

    if (!summaries?.length) return;

    console.log(`[Bridge] Populating sidebar with ${summaries.length} chat(s)`);

    // Register sidebar entries for every chat (no messages dispatched)
    for (const summary of summaries) {
      if (!summary?.id) continue;
      this.upsertChatEntry(summary.id, {
        title: summary.title ?? 'Chat',
        status: summary.status ?? 'idle',
      });
    }

    // Build a priority-ordered list of chats to try loading.
    // The viewed chat (when re-syncing) comes first, then the preferred one
    // (from previous session), then most-recent-first.
    const candidates: ChatSummary[] = [];
    // Tried even when missing from the summaries: a 404 then falls back.
    const viewed: ChatSummary | null = viewedChatId
      ? summaries.find((s) => s.id === viewedChatId) ?? ({ id: viewedChatId } as ChatSummary)
      : null;
    if (viewed) candidates.push(viewed);
    const preferred = this.preferredChatId
      ? summaries.find((s) => s.id === this.preferredChatId)
      : null;
    if (preferred && preferred.id !== viewed?.id) candidates.push(preferred);
    // Add remaining summaries in reverse order (most recent first), skipping those above.
    for (let i = summaries.length - 1; i >= 0; i--) {
      if (summaries[i].id !== viewed?.id && summaries[i].id !== preferred?.id) {
        candidates.push(summaries[i]);
      }
    }

    // Try each candidate until one loads successfully.
    let loaded = false;
    let hadTransientFailures = false;
    for (const candidate of candidates) {
      if (!candidate?.id) continue;
      this.currentChatId = candidate.id;
      const result = await this.loadChatMessages(candidate.id);
      if (this.disposed) return;
      if (result === true) {
        // Clear stale preferred if we had to fall back to a different chat.
        if (preferred && candidate.id !== preferred.id && candidate.id !== viewed?.id) {
          console.log(`[Bridge] Preferred chat ${this.preferredChatId} no longer exists, fell back to ${candidate.id}`);
          this.preferredChatId = null;
        }
        loaded = true;
        this.restoreRetryCount = 0; // Reset retry counter on success
        break;
      }
      if (result === 'not_found') {
        // Chat is confirmed deleted on the server — remove stale sidebar entry.
        console.warn(`[Bridge] Chat ${candidate.id} no longer exists, removing from sidebar`);
        this.removeChatEntry(candidate.id);
      } else if (candidate.id === viewed?.id) {
        // The chat the user is viewing failed transiently: keep it selected
        // and retry it, rather than switching the user to another chat.
        console.warn(`[Bridge] Viewed chat ${candidate.id} failed to load (transient error), retrying it`);
        this.scheduleRestoreRetry();
        this.notifyChatListChange();
        return;
      } else {
        // Transient error (timeout, network, 500) — keep the sidebar entry
        // so the user can retry later. Don't remove valid chats on flaky networks.
        console.warn(`[Bridge] Chat ${candidate.id} failed to load (transient error), keeping sidebar entry`);
        hadTransientFailures = true;
      }
    }

    // If nothing loaded, clear stale preferred and reset current chat so
    // the webview shows a clean welcome screen instead of a ghost entry.
    if (!loaded) {
      this.currentChatId = null;
      this.preferredChatId = null;

      // If we had transient failures (not 404s), schedule a retry — the
      // server is likely temporarily unreachable after a page refresh.
      if (hadTransientFailures) this.scheduleRestoreRetry();
    }

    this.notifyChatListChange();
  }

  /** Schedule `retryRestoreChats()` with an increasing delay, up to MAX_RESTORE_RETRIES. */
  private scheduleRestoreRetry(): void {
    if (this.restoreRetryCount >= WebBridge.MAX_RESTORE_RETRIES) {
      console.error(`[Bridge] Giving up after ${this.restoreRetryCount} restore retries. Chats may be available — try refreshing the page.`);
      return;
    }
    this.restoreRetryCount++;
    const delay = 2_000 * this.restoreRetryCount; // Increasing delay: 2s, 4s, 6s
    console.log(`[Bridge] Scheduling automatic chat restore retry ${this.restoreRetryCount}/${WebBridge.MAX_RESTORE_RETRIES} in ${delay}ms...`);
    setTimeout(() => {
      if (!this.disposed && !this.loadedChatIds.size) {
        this.retryRestoreChats();
      }
    }, delay);
  }

  /**
   * Lazy-load a single chat's messages from the server and dispatch them
   * to the webview. Skips if the chat was already loaded.
   *
   * Performance: checks the in-memory message cache first to avoid a REST
   * round-trip within a connection. Falls back to REST
   * on cache miss, and populates the cache on success.
   *
   * Called automatically on initial connect (for the most recent chat)
   * and on demand when the user switches chats.
   *
   * @returns `true` if the chat was successfully loaded (or was already loaded),
   *          `'not_found'` if the chat is confirmed deleted on the server (404),
   *          `'error'` if loading failed due to a transient issue (timeout, network, 500).
   */
  async loadChatMessages(chatId: string): Promise<boolean | 'not_found' | 'error'> {
    if (this.disposed) return 'error';
    if (this.loadedChatIds.has(chatId)) return true;

    // The same chat opened twice shares one load: a second one would clear
    // and replay its own, possibly older, snapshot after the first.
    const inFlight = this.chatLoads.get(chatId);
    if (inFlight) return inFlight;
    const load = this.fetchAndRestoreChat(chatId);
    this.chatLoads.set(chatId, load);
    try {
      return await load;
    } finally {
      if (this.chatLoads.get(chatId) === load) this.chatLoads.delete(chatId);
    }
  }

  /** The load of `loadChatMessages()`, which shares it between callers. */
  private async fetchAndRestoreChat(chatId: string): Promise<boolean | 'not_found' | 'error'> {
    const connection = this.connection;
    const generation = this.loadGeneration;
    this.loadingChatIds.add(chatId);
    try {
      console.log(`[Bridge] Loading messages for chat ${chatId}`);

      // Try cache first — instant restore without network
      const cached = messageCache.get(this.host, chatId);
      let chat = cached?.chat ?? null;

      if (chat) {
        console.log(`[Bridge] Cache hit for chat ${chatId} (${chat.messages?.length ?? 0} msgs)`);
      } else {
        // Cache miss — fetch from server with retries
        const result = await this.fetchChatWithRetry(chatId);
        // A new connection, or a reconnect reloading the chats meanwhile: this answer predates it.
        if (this.disposed || connection !== this.connection || generation !== this.loadGeneration) return 'error';
        if (result === WebBridge.CHAT_NOT_FOUND) return 'not_found';
        if (result === WebBridge.CHAT_FETCH_ERROR) return 'error';
        chat = result;

        // Populate cache for future use
        messageCache.set(this.host, chatId, chat);
      }

      this.loadedChatIds.add(chatId);

      // Clear any partial content the webview may already have from live SSE
      // events (e.g. a running chat that streamed new content before the user
      // clicked on it), or stale content from a previous session (reconnect).
      // This prevents duplicates when we replay the history.
      // Safe for non-existent chats — the reducer no-ops via an existence guard.
      this.dispatch('chat/cleared', { chatId, messages: true });

      const events = chatToRestoreEvents(chat);
      this.shownCalls.delete(chatId);
      this.recordShownCalls(chatId, chat.messagesMeta, chat.messages ?? []);

      // Always dispatch at least one event so the webview's Redux store
      // creates the chat entry (the addContentReceived reducer auto-creates
      // chats on first content). For empty chats, send a metadata event.
      if (events.length === 0) {
        events.push({
          chatId,
          role: 'system' as const,
          content: { type: 'metadata', title: chat?.title ?? 'Chat' },
        });
      }

      // An idle chat ends any turn the page still shows: one that ended while
      // it was disconnected missed its idle event, and `chat/cleared` keeps
      // the progress, so it stayed running, queued prompts and Stop did nothing.
      if (chat.status === 'idle') {
        events.push({ chatId, role: 'system', content: { type: 'progress', state: 'finished' } });
      }

      // Batch-dispatch all events in a single postMessage → single Redux
      // dispatch → single Immer draft → single React render. This is orders
      // of magnitude faster than dispatching each event individually (which
      // would cause N separate Immer drafts and N React renders).
      this.dispatch('chat/batchContentReceived', events);

      // A paged fetch: where the loaded messages sit in the history, so the
      // webview offers (and loads, on scrolling up) the older ones.
      if (chat.messagesMeta) {
        this.dispatch('chat/historyMeta', { chatId, meta: chat.messagesMeta });
      }

      // The chat's own model, agent and variant, scoped to it, as ECA sends
      // editors when they reopen a chat: otherwise it shows the session
      // defaults. Only after the batch: the reducer ignores unknown chats.
      const selection = {
        ...(chat.model ? { selectModel: chat.model } : {}),
        ...(chat.agent ? { selectAgent: chat.agent } : {}),
        ...(chat.variant !== undefined ? { selectVariant: chat.variant } : {}),
      };
      if (Object.keys(selection).length > 0) {
        this.dispatch('config/updated', { chatId, chat: selection });
      }

      // The question reducer ignores unknown chats, so restore interactive
      // state only after the content batch has created its destination.
      for (const question of chatToPendingQuestions(chat)) {
        this.dispatch('chat/askQuestion', question);
      }

      console.log(`[Bridge] Restored ${chat?.messages?.length ?? 0} message(s) for chat ${chatId}`);
      return true;
    } catch (err) {
      console.error(`[Bridge] Failed to load messages for chat ${chatId}:`, err);
      return 'error';
    } finally {
      // A load of this connection may have the chat now, not a dropped one.
      if (connection === this.connection && generation === this.loadGeneration) this.loadingChatIds.delete(chatId);
      this.flushRestoreQueue();
    }
  }

  /** Result of fetchChatWithRetry — discriminates 404 from transient errors. */
  private static readonly CHAT_NOT_FOUND = 'not_found' as const;
  private static readonly CHAT_FETCH_ERROR = 'fetch_error' as const;

  /**
   * Fetch a chat from the REST API with retries and exponential backoff.
   * Does NOT retry on "does not exist" errors (404) — the chat is gone.
   *
   * Returns the chat on success, or a discriminated string indicating
   * whether the failure was a confirmed 404 ('not_found') or a transient
   * error ('fetch_error'). This lets the caller decide whether to remove
   * the sidebar entry (404) or keep it (transient).
   */
  private async fetchChatWithRetry(
    chatId: string,
  ): Promise<import('./types').RemoteChat | 'not_found' | 'fetch_error'> {
    const MAX_ATTEMPTS = 3;
    const RETRY_DELAY_MS = 500;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        // The newest page only; servers without paging send the whole chat.
        return await this.api.getChat(chatId, { limit: HISTORY_PAGE });
      } catch (err: any) {
        // Don't retry on 404 — the chat is definitively gone.
        // Check both the HTTP status code (attached by api.request()) and
        // the error message for robustness.
        if (err?.status === 404 || err?.message?.includes('does not exist')) {
          console.warn(`[Bridge] Chat ${chatId} does not exist on the server`);
          return WebBridge.CHAT_NOT_FOUND;
        }

        if (attempt < MAX_ATTEMPTS) {
          console.warn(`[Bridge] Fetch attempt ${attempt}/${MAX_ATTEMPTS} failed for chat ${chatId}, retrying in ${RETRY_DELAY_MS}ms...`, err);
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        } else {
          console.error(`[Bridge] All ${MAX_ATTEMPTS} fetch attempts failed for chat ${chatId}:`, err);
        }
      }
    }
    return WebBridge.CHAT_FETCH_ERROR;
  }

  /**
   * A page of older messages for the webview (`chat/history`): the newest
   * `limit` before the cursor, as content events, with where they sit in
   * the history. A stale cursor answers `cursor_expired`: the webview then
   * opens the chat again at its newest messages (`reopenChat`).
   */
  async loadHistoryPage(
    chatId: string,
    before: string,
    limit?: number,
  ): Promise<
    | { contents: RestoreEvent[]; meta?: ChatHistoryMeta }
    | { error: { code: string; message: string } }
  > {
    if (this.disposed) return { error: { code: 'disconnected', message: 'Not connected to the server.' } };
    try {
      const page = await this.api.getChat(chatId, { limit: limit ?? HISTORY_PAGE, before });
      const messages = page.messages ?? [];
      const contents = messagesToRestoreEvents(chatId, messages, this.shownCalls.get(chatId)?.get(before));
      this.recordShownCalls(chatId, page.messagesMeta, messages);
      return { contents, ...(page.messagesMeta ? { meta: page.messagesMeta } : {}) };
    } catch (err: unknown) {
      // The server's code (`cursor_expired`, `chat_not_found`), else by status.
      const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
      const message = String(e?.message ?? err);
      const code = typeof e?.code === 'string' ? e.code
        : e?.status === 409 ? 'cursor_expired'
          : e?.status === 404 ? 'chat_not_found'
            : 'fetch_error';
      return { error: { code, message } };
    }
  }

  /** Note the calls a batch split from their results for the page before it (see `shownCalls`). */
  private recordShownCalls(chatId: string, meta: ChatHistoryMeta | undefined, messages: StoredMessage[]): void {
    if (!meta?.beforeCursor) return;
    const split = splitCallIds(messages);
    if (split.size === 0) return;
    const byCursor = this.shownCalls.get(chatId) ?? new Map<string, Set<string>>();
    byCursor.set(meta.beforeCursor, split);
    this.shownCalls.set(chatId, byCursor);
  }

  /**
   * Open a loaded chat again at its newest messages (webview `chat/open`
   * with a `limit`): its history changed in a way the loaded part can't
   * follow, e.g. a stale page cursor. A load already on its way may predate
   * that change, so it lands first and the chat loads anew after it.
   */
  async reopenChat(chatId: string): Promise<boolean | 'not_found' | 'error'> {
    if (this.disposed) return 'error';
    await this.chatLoads.get(chatId);
    this.loadedChatIds.delete(chatId);
    messageCache.invalidate(this.host, chatId);
    const result = await this.loadChatMessages(chatId);
    if (result === 'not_found') {
      // Deleted on the server meanwhile, as `selectChat` handles it.
      this.removeChatEntry(chatId);
      if (this.currentChatId === chatId) this.currentChatId = null;
      this.notifyChatListChange();
    }
    return result;
  }

  /**
   * Replay SSE events that were queued while restoring or lazily loading a chat.
   * Called in the `finally` blocks of `dispatchInitialState()`,
   * `syncAfterReconnect()`, and `loadChatMessages()`.
   */
  private flushRestoreQueue(): void {
    if (this.disposed || this.restoring) return;
    if (this.restoreQueue.length === 0) return;

    const queued = this.restoreQueue;
    this.restoreQueue = [];
    console.log(`[Bridge] Replaying ${queued.length} queued SSE event(s) from restore window`);

    for (const event of queued) {
      this.handleSSEEvent(event, true);
    }
  }

  /**
   * Retry chat restoration after a transient failure.
   * Resets the dispatch guard and loaded state, then re-runs `restoreChats()`.
   * Safe to call multiple times — protected by the `restoring` flag.
   */
  private async retryRestoreChats(): Promise<void> {
    if (this.restoring || this.disposed) return;

    console.log('[Bridge] Retrying chat restore...');
    // A chat the user picked meanwhile is the one to load.
    const viewedChatId = this.currentChatId;
    this.restoring = true;
    try {
      this.loadedChatIds.clear();
      // A load from before the gap must not stand in for a fresh one.
      this.chatLoads.clear();
      this.loadGeneration++;
      await this.restoreChats(viewedChatId);
    } catch (err) {
      console.error('[Bridge] Retry of chat restore failed:', err);
    } finally {
      this.restoring = false;
      this.flushRestoreQueue();
    }
  }

  // ---------------------------------------------------------------------------
  // Outbound message handling (webview → REST)
  // ---------------------------------------------------------------------------

  /** Register the CustomEvent listener for webview outbound messages. */
  private registerOutboundHandler(): void {
    this.outboundListener = (e: Event) => {
      const msg = (e as CustomEvent).detail;
      if (msg) this.routeOutbound(msg);
    };
    window.addEventListener('eca-web-send', this.outboundListener);
  }

  /** Register on window.__ecaWebTransport for the 'web' editor case. */
  private registerTransport(): void {
    window.__ecaWebTransport = {
      send: (msg: { type: string; data: any }) => this.routeOutbound(msg),
    };
  }

  /** Build the context and delegate to the outbound handler. */
  private routeOutbound(msg: { type: string; data: any }): void {
    const ctx: OutboundContext = {
      api: this.api,
      dispatch: (type, data) => this.dispatch(type, data),
      getCurrentChatId: () => this.currentChatId,
      setCurrentChatId: (id) => { this.currentChatId = id; },
      dispatchInitialState: () => this.dispatchInitialState(),
      loadChatMessages: (chatId) => this.loadChatMessages(chatId),
      loadHistoryPage: (chatId, before, limit) => this.loadHistoryPage(chatId, before, limit),
      reopenChat: (chatId) => this.reopenChat(chatId),
      reportError: (message) => this.onActionError?.(message),
      isDictationSupported: () => this.sessionState?.dictationSupported === true,
    };
    handleOutbound(msg, ctx);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Upsert an MCP server and dispatch the full updated list. */
  private upsertMcpServer(server: MCPServerUpdatedParams): void {
    const idx = this.mcpServers.findIndex((s) => s.name === server.name);
    if (idx >= 0) {
      // Immutable update — replace the array instead of mutating
      this.mcpServers = [
        ...this.mcpServers.slice(0, idx),
        server,
        ...this.mcpServers.slice(idx + 1),
      ];
    } else {
      this.mcpServers = [...this.mcpServers, server];
    }
    this.dispatch('tool/serversUpdated', this.mcpServers);
  }

  /** Build session config from the SSE session:connected payload. */
  private buildSessionConfig(data: SSESessionConnectedPayload): SessionConfig {
    return {
      chat: {
        models: (data.models || []).map((m) => m.id || String(m)),
        agents: (data.agents || []).map((a) => a.id || String(a)),
        welcomeMessage: data.welcomeMessage || 'Welcome to ECA Web',
        selectModel: data.selectModel,
        selectAgent: data.selectAgent,
        variants: data.variants || [],
        selectedVariant: data.selectedVariant || null,
        // Older servers don't send it: leave it out, so the webview keeps
        // whatever a later config/updated tells.
        ...(data.transcription && Array.isArray(data.transcription.providers)
          ? { transcription: { providers: [...data.transcription.providers] } }
          : {}),
      },
    };
  }

  /**
   * Streamed content types that only update the chat's state (no webview
   * side effects such as `editor/refresh` on a finished write tool), so a
   * frame's worth of them can go as one `chat/batchContentReceived`.
   */
  private static readonly STREAM_DELTA_TYPES = new Set([
    'text', 'reasonText', 'toolCallPrepare', 'toolCallRunning', 'usage',
  ]);

  /** Stream deltas waiting for the next frame (see `dispatch`). */
  private pendingContent: unknown[] = [];

  /**
   * Dispatch a message to the webview via window.postMessage.
   *
   * Streamed deltas (tokens) are held until the next animation frame and
   * sent as one batch: one Redux update and one render per frame instead
   * of one per token, which phones can't keep up with on long chats. Any
   * other message first sends what is held, so the order never changes.
   * Without requestAnimationFrame (tests), or in a hidden tab (where it
   * doesn't run, so held deltas would pile up), everything goes at once.
   */
  private dispatch(type: string, data: unknown): void {
    if (
      type === 'chat/contentReceived'
      && typeof requestAnimationFrame === 'function'
      && !(typeof document !== 'undefined' && document.hidden)
      && WebBridge.STREAM_DELTA_TYPES.has((data as { content?: { type?: string } })?.content?.type ?? '')
    ) {
      if (this.pendingContent.length === 0) {
        requestAnimationFrame(() => this.flushContent());
        // Frames can stall while the tab is visible (e.g. a busy main thread):
        // held tokens still go within a moment.
        setTimeout(() => this.flushContent(), HELD_CONTENT_MAX_MS);
      }
      this.pendingContent.push(data);
      return;
    }
    this.flushContent();
    window.postMessage({ type, data }, '*');
  }

  /** Send the held stream deltas, one batch (see `dispatch`). */
  private flushContent(): void {
    if (this.pendingContent.length === 0) return;
    const events = this.pendingContent;
    this.pendingContent = [];
    if (this.disposed) return;
    window.postMessage(
      events.length === 1
        ? { type: 'chat/contentReceived', data: events[0] }
        : { type: 'chat/batchContentReceived', data: events },
      '*',
    );
  }

  // ---------------------------------------------------------------------------
  // Chat entry tracking (for sidebar)
  // ---------------------------------------------------------------------------

  /** Notify the sidebar callback of chat list changes. */
  private notifyChatListChange(): void {
    this.onChatListChange?.([...this.chatEntries], this.currentChatId);
  }

  /**
   * Upsert a chat entry by ID (creates if missing, updates if present).
   * Returns whether the list changed (an entry already so is left as is).
   */
  private upsertChatEntry(id: string, partial: Partial<Omit<ChatEntry, 'id'>>): boolean {
    const idx = this.chatEntries.findIndex((e) => e.id === id);
    if (idx >= 0) {
      // Nothing new (most streamed content): keep the list as is.
      const entry = this.chatEntries[idx];
      const keys = Object.keys(partial) as (keyof typeof partial)[];
      if (keys.every((k) => entry[k] === partial[k])) return false;
      this.chatEntries = [
        ...this.chatEntries.slice(0, idx),
        { ...this.chatEntries[idx], ...partial },
        ...this.chatEntries.slice(idx + 1),
      ];
    } else {
      this.chatEntries = [
        ...this.chatEntries,
        { id, title: partial.title ?? `Chat`, status: partial.status ?? 'idle' },
      ];
    }
    return true;
  }

  /** Remove a chat entry by ID. */
  private removeChatEntry(id: string): void {
    this.chatEntries = this.chatEntries.filter((e) => e.id !== id);
  }
}
