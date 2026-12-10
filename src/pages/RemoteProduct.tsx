/**
 * RemoteProduct — orchestrates multiple remote ECA connections.
 *
 * Manages the connection lifecycle:
 * - Stores connections in localStorage (via storage/connections.ts)
 * - Tests connectivity before adding (via bridge/connection.ts)
 * - Renders a tab bar for switching (ConnectionBar)
 * - Renders either the connect form or the active session
 *
 * Supports deep-linking via `?host=...&pass=...` query params.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { EcaRemoteApi } from '../bridge/api';
import { getMixedContentErrorHint, probePort, testConnection } from '../bridge/connection';
import type { WebBridge } from '../bridge/transport';
import type { ChatEntry, WorkspaceFolder } from '../bridge/types';
import type { Protocol } from '../bridge/utils';
import { ipToSslipHostname, isRawPrivateIp } from '../bridge/utils';
import { ChatSidebar, ChatSidebarToggle } from '../components/ChatSidebar';
import {
  SW_OPEN_CHAT,
  SW_VIEWING,
  applyChatLink,
  chatLinkFromSearch,
  clearChatLink,
  connectionForLink,
  currentPushState,
  disablePush,
  enablePush,
  forgetConnectionPush,
  isPushAvailable,
  isPushSupported,
  latestRequests,
  loadPushKinds,
  needsHomeScreen,
  refreshPushRegistration,
  resolvePushKinds,
  serialPerKey,
  updatePushKinds,
  type PushKind,
  type PushState,
  type ViewingReply,
} from '../push/push';
import {
  consumeDeepLink,
  loadActiveId,
  loadConnections,
  saveActiveId,
  saveConnections,
} from '../storage/connections';
import { ConnectionBar, type ConnectionEntry } from './ConnectionBar';
import { ConnectForm, type DiscoveryProgress } from './ConnectForm';
import { RemoteSession, type SessionStatus } from './RemoteSession';
import './RemoteProduct.css';

/** Port range for auto-discovery */
const DISCOVERY_PORT_START = 7777;
const DISCOVERY_PORT_END = 7796;

const apiFor = (entry: ConnectionEntry) => new EcaRemoteApi(entry.host, entry.password, entry.protocol);

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The connections and the active one on load. A clicked notification that
 * opened ECA applies here, before the first render: the session must
 * connect on its chat, not on the one shown last.
 */
function initialConnections(): { entries: ConnectionEntry[]; activeId: string | null } {
  const entries = loadConnections().map((c) => ({ ...c, status: 'idle' as const }));
  return applyChatLink(entries, loadActiveId(), chatLinkFromSearch(window.location.search));
}

export function RemoteProduct() {
  const [initial] = useState(initialConnections);
  const [entries, setEntries] = useState<ConnectionEntry[]>(initial.entries);
  const [activeId, setActiveId] = useState<string | null>(initial.activeId);
  const [showForm, setShowForm] = useState(false);
  const [formConnecting, setFormConnecting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [activeBridge, setActiveBridge] = useState<WebBridge | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [chatEntries, setChatEntries] = useState<ChatEntry[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [workspaceFolders, setWorkspaceFolders] = useState<(WorkspaceFolder | string)[]>([]);
  const [trust, setTrust] = useState(false);
  const [pushState, setPushState] = useState<PushState>('pending');
  const [pushKinds, setPushKinds] = useState<PushKind[] | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryProgress | null>(null);
  const discoveryAbortRef = useRef<AbortController | null>(null);

  // --- Persistence ---

  useEffect(() => {
    saveConnections(entries.map(({ id, host, password, protocol, workspaceFolders, lastChatId }) => ({ id, host, password, protocol, workspaceFolders, lastChatId })));
  }, [entries]);

  useEffect(() => {
    saveActiveId(activeId);
  }, [activeId]);

  // --- Proactive workspace folder fetch ---
  // For entries that don't have workspace folders yet (e.g. freshly added or
  // loaded from storage before this feature existed), fire a lightweight
  // session request to populate them. Uses a ref to avoid re-fetching.

  const fetchedWorkspaceIdsRef = useRef(new Set<string>());

  useEffect(() => {
    for (const entry of entries) {
      if (entry.workspaceFolders || fetchedWorkspaceIdsRef.current.has(entry.id)) continue;
      fetchedWorkspaceIdsRef.current.add(entry.id);

      const api = new EcaRemoteApi(entry.host, entry.password, entry.protocol);
      api.session()
        .then((session) => {
          if (session.workspaceFolders?.length) {
            setEntries((prev) =>
              prev.map((e) =>
                e.id === entry.id && !e.workspaceFolders
                  ? { ...e, workspaceFolders: session.workspaceFolders }
                  : e,
              ),
            );
          }
        })
        .catch(() => { /* server not reachable yet — will populate when session connects */ });
    }
  }, [entries]);

  // --- Deep-link on mount ---

  useEffect(() => {
    // A clicked notification's link applied already (initialConnections).
    clearChatLink();
    const deepLink = consumeDeepLink();
    if (deepLink) {
      // The same server again: its connection, so its push registration stays one.
      const existing = entries.find((e) => e.host === deepLink.host);
      const id = existing?.id ?? crypto.randomUUID();
      setEntries((prev) => (existing
        ? prev.map((e) => (e.id === id ? { ...e, password: deepLink.password, protocol: deepLink.protocol } : e))
        : [...prev, { id, ...deepLink, status: 'idle' }]));
      setActiveId(id);
      setShowForm(false);
    }
  }, []);

  // --- Listen for sidebar toggle from webview ---

  useEffect(() => {
    const handler = () => setSidebarOpen((prev) => !prev);
    window.addEventListener('eca-toggle-sidebar', handler);
    return () => window.removeEventListener('eca-toggle-sidebar', handler);
  }, []);

  // --- Guard stale / missing activeId ---

  useEffect(() => {
    if (entries.length > 0 && !entries.find((e) => e.id === activeId)) {
      setActiveId(entries[entries.length - 1].id);
    }
  }, [entries, activeId]);

  // --- Connection management ---

  const addConnection = useCallback(async (host: string, password: string, protocol?: Protocol) => {
    setFormConnecting(true);
    setFormError(null);

    // Rewrite raw private IPs to sslip.io hostname for HTTPS connections
    const effectiveHost = protocol === 'https' && isRawPrivateIp(host)
      ? ipToSslipHostname(host)
      : host;

    try {
      const error = await testConnection(effectiveHost, password, protocol);
      if (error) {
        setFormError(error);
        return;
      }

      // If a connection to this host already exists, switch to it
      const existing = entries.find((e) => e.host === effectiveHost);
      if (existing) {
        // Update password/protocol in case they changed
        if (existing.password !== password || existing.protocol !== protocol) {
          setEntries((prev) =>
            prev.map((e) => (e.id === existing.id ? { ...e, password, protocol } : e)),
          );
        }
        setActiveId(existing.id);
        setShowForm(false);
        return;
      }

      const id = crypto.randomUUID();
      setEntries((prev) => [...prev, { id, host: effectiveHost, password, protocol, status: 'idle' }]);
      setActiveId(id);
      setShowForm(false);
    } catch {
      setFormError('Unexpected error. Please try again.');
    } finally {
      setFormConnecting(false);
    }
  }, [entries]);

  /** Auto-discover ECA servers on ports 7777–7796 in parallel. */
  const discoverConnections = useCallback(async (host: string, password: string, protocol?: Protocol) => {
    // Abort any previous discovery
    discoveryAbortRef.current?.abort();
    const abort = new AbortController();
    discoveryAbortRef.current = abort;

    setFormConnecting(true);
    setFormError(null);

    const ports: number[] = [];
    for (let p = DISCOVERY_PORT_START; p <= DISCOVERY_PORT_END; p++) ports.push(p);

    const progress: DiscoveryProgress = { total: ports.length, checked: 0, found: [] };
    setDiscovery({ ...progress });

    await Promise.allSettled(
      ports.map(async (port) => {
        if (abort.signal.aborted) return;
        const alive = await probePort(host, port, protocol);
        if (abort.signal.aborted) return;

        progress.checked++;
        if (alive) progress.found.push(port);
        setDiscovery({ ...progress, found: [...progress.found] });
      }),
    );

    if (abort.signal.aborted) return;

    // Only error when zero servers were discovered
    if (progress.found.length === 0) {
      const mixedHint = getMixedContentErrorHint(host, protocol);
      const base = 'No ECA servers found on ports 7777–7796.';
      setFormError(mixedHint ? `${base} ${mixedHint}` : `${base} Check the host and password.`);
      setFormConnecting(false);
      return;
    }

    // Create a connection entry for each found port, select the latest (highest port)
    let latestId: string | null = null;
    let latestPort = -1;
    const shouldRewrite = protocol === 'https' && isRawPrivateIp(host);
    setEntries((prev) => {
      const next = [...prev];
      for (const port of progress.found) {
        const rawHostWithPort = `${host}:${port}`;
        const hostWithPort = shouldRewrite ? ipToSslipHostname(rawHostWithPort) : rawHostWithPort;
        const existing = next.find((e) => e.host === hostWithPort);
        if (existing) {
          // Update credentials if needed
          if (existing.password !== password || existing.protocol !== protocol) {
            Object.assign(existing, { password, protocol });
          }
          if (port > latestPort) { latestPort = port; latestId = existing.id; }
        } else {
          const id = crypto.randomUUID();
          next.push({ id, host: hostWithPort, password, protocol, status: 'idle' });
          if (port > latestPort) { latestPort = port; latestId = id; }
        }
      }
      return next;
    });

    if (latestId) setActiveId(latestId);
    setShowForm(false);
    setFormConnecting(false);
    // Clear discovery progress after a short delay to let user see the result
    setTimeout(() => setDiscovery(null), 300);
  }, []);

  const removeConnection = useCallback((id: string) => {
    // Its server stops pushing to this device, and its registration goes.
    const removed = entries.find((e) => e.id === id);
    if (removed) {
      removedRef.current.add(id);
      void forgetConnectionPush(apiFor(removed), id);
    }
    setEntries((prev) => {
      const remaining = prev.filter((e) => e.id !== id);
      if (id === activeId) {
        setActiveId(remaining.length > 0 ? remaining[0].id : null);
      }
      return remaining;
    });
  }, [activeId, entries]);

  const switchConnection = useCallback((id: string) => {
    setActiveId(id);
    setShowForm(false);
  }, []);

  const handleStatusChange = useCallback(
    (connId: string, status: SessionStatus, error?: string) => {
      setEntries((prev) =>
        prev.map((e) => (e.id === connId ? { ...e, status, error } : e)),
      );
    },
    [],
  );

  const handleBridgeChange = useCallback((bridge: WebBridge | null) => {
    setActiveBridge(bridge);
    if (bridge) {
      // Capture the active connection ID for this bridge's callbacks.
      // Safe because RemoteSession is keyed by activeEntry.id — so the
      // bridge always corresponds to the connection that was active when
      // this callback was created.
      const connId = activeId;

      /** Push workspace folders into both top-level state and the matching ConnectionEntry. */
      const syncFolders = () => {
        const folders = bridge.getWorkspaceFolders();
        setWorkspaceFolders(folders);
        if (connId && folders.length > 0) {
          setEntries((prev) =>
            prev.map((e) =>
              e.id === connId ? { ...e, workspaceFolders: folders } : e,
            ),
          );
        }
      };

      bridge.onTrustChanged((t) => setTrust(t));

      bridge.onChatListChanged((entries, selected) => {
        setChatEntries(entries);
        setSelectedChatId(selected);
        // Persist the last viewed chat ID so it can be restored on reconnect.
        // When selected is null (all chats failed to load), clear the stale
        // lastChatId so it doesn't keep 404-ing on every subsequent connect.
        if (connId) {
          setEntries((prev) => {
            const entry = prev.find((e) => e.id === connId);
            if ((entry?.lastChatId ?? null) === (selected ?? null)) return prev;
            return prev.map((e) =>
              e.id === connId ? { ...e, lastChatId: selected ?? undefined } : e,
            );
          });
        }
        // Workspace folders become available after session:connected,
        // which fires before chats are restored — so pick them up here.
        syncFolders();
      });
      setChatEntries(bridge.getChatEntries());
      setSelectedChatId(bridge.getSelectedChatId());
      syncFolders();
    } else {
      setChatEntries([]);
      setSelectedChatId(null);
      setWorkspaceFolders([]);
      setTrust(false);
    }
  }, [activeId]);

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => !prev);
  }, []);

  const handleToggleTrust = useCallback(() => {
    activeBridge?.toggleTrust();
  }, [activeBridge]);

  // --- Web push opt-in (one subscription per connection, see src/push/push.ts) ---

  const activeEntry = entries.find((e) => e.id === activeId);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  /** Each check of the state shown and each toggle takes a token: the latest wins. */
  const pushChecks = useRef(latestRequests()).current;
  /** Each change of the kinds takes one: only the latest may revert on failure. */
  const kindsChanges = useRef(latestRequests()).current;
  /** What reaches a server's subscription, one after the other per connection. */
  const pushQueue = useRef(serialPerKey()).current;
  /** Connections whose toggle is in flight: its end tells their state. */
  const pushTogglingRef = useRef(new Set<string>());
  /** Connections removed: an enable ending after it turns itself off again. */
  const removedRef = useRef(new Set<string>());
  /** Bumped when the active bridge reconnects: checks and registers again. */
  const [reconnects, setReconnects] = useState(0);

  useEffect(() => activeBridge?.onReconnected(() => setReconnects((n) => n + 1)), [activeBridge]);

  // The kinds are the connection's.
  useEffect(() => {
    setPushKinds(activeId ? loadPushKinds(activeId) : null);
  }, [activeId]);

  // The active connection's push state, once connected (again): an ECA
  // older than push offers none. Until known, it shows as pending, not as
  // the previous connection's.
  useEffect(() => {
    const current = pushChecks();
    if (!isPushSupported()) {
      setPushState(needsHomeScreen() ? 'homescreen' : 'unsupported');
      return;
    }
    setPushState('pending');
    const entry = entriesRef.current.find((e) => e.id === activeId);
    if (!entry || !activeBridge || pushTogglingRef.current.has(entry.id)) return;
    const connId = entry.id;
    const api = apiFor(entry);
    (async () => {
      const state = (await isPushAvailable(api)) ? await currentPushState(connId) : 'unavailable';
      if (!current()) return;
      setPushState(state);
      if (state !== 'on') return;
      // A new sw.js reaches the registration only this way.
      void refreshPushRegistration(connId);
      // Registered again, with its kinds: the server may have lost it.
      try {
        const kinds = await pushQueue(connId, async () => {
          const { kinds, chosen } = await resolvePushKinds(api, connId);
          await updatePushKinds(api, connId, kinds, { save: chosen });
          return kinds;
        });
        // Unless the user chose meanwhile.
        if (current()) setPushKinds((shown) => shown ?? kinds);
      } catch (err) {
        if (!current()) return;
        setPushState('off');
        activeBridge.reportActionError(`Couldn't register this device for notifications: ${errorText(err)}`);
      }
    })();
  }, [activeId, activeBridge, reconnects]);

  const handleTogglePush = useCallback(async () => {
    const entry = activeEntry;
    const bridge = activeBridge;
    if (!entry || pushTogglingRef.current.has(entry.id) || (pushState !== 'on' && pushState !== 'off')) return;
    const connId = entry.id;
    const api = apiFor(entry);
    // Decided from the state shown, without waiting: enablePush asks for
    // the permission first, while the tap still counts as the user's.
    const enabling = pushState === 'off';
    pushChecks();
    pushTogglingRef.current.add(connId);
    setPushState('pending');
    let next: PushState;
    try {
      next = enabling
        ? await enablePush(api, connId, () => !removedRef.current.has(connId))
        : await disablePush(api, connId);
    } catch (err) {
      next = 'off';
      bridge?.reportActionError(`Couldn't turn notifications on: ${errorText(err)}`);
    } finally {
      pushTogglingRef.current.delete(connId);
    }
    // Another connection is shown now: its own check tells its state.
    if (activeIdRef.current !== connId) return;
    setPushState(next);
    if (next === 'on') setPushKinds(loadPushKinds(connId));
  }, [activeEntry, activeBridge, pushState]);

  const handlePushKindsChange = useCallback(async (kinds: PushKind[]) => {
    const entry = activeEntry;
    if (!entry) return;
    const connId = entry.id;
    const latest = kindsChanges();
    const previous = pushKinds;
    setPushKinds(kinds);
    try {
      await pushQueue(connId, () => updatePushKinds(apiFor(entry), connId, kinds));
    } catch (err) {
      if (!latest() || activeIdRef.current !== connId) return;
      setPushKinds(loadPushKinds(connId) ?? previous);
      activeBridge?.reportActionError(`Couldn't change what notifies this device: ${errorText(err)}`);
    }
  }, [activeEntry, activeBridge, pushKinds]);

  // The service worker asks which chat is shown (no notification about the
  // one the user is looking at) and opens the chat of a clicked notification.
  const swContext = useRef({ activeEntry, activeBridge, selectedChatId });
  swContext.current = { activeEntry, activeBridge, selectedChatId };

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
    const onMessage = (event: MessageEvent) => {
      const { activeEntry, activeBridge, selectedChatId } = swContext.current;
      const message = event.data as {
        type?: string; chatId?: string; connection?: string | null; host?: string | null;
      } | null;
      if (message?.type === SW_VIEWING) {
        const reply: ViewingReply = {
          chatId: selectedChatId,
          visible: document.visibilityState === 'visible' && document.hasFocus(),
        };
        event.ports[0]?.postMessage(reply);
      } else if (message?.type === SW_OPEN_CHAT && message.chatId) {
        const chatId = message.chatId;
        const entry = connectionForLink(entriesRef.current, {
          chatId, connection: message.connection ?? null, host: message.host ?? null,
        });
        // A connection no longer here: the service worker brought ECA to the front, that's all.
        if (!entry) return;
        if (entry.id === activeEntry?.id && activeBridge) {
          void activeBridge.selectChat(chatId);
        } else {
          // Not connected yet: the session opens it once it is (see RemoteSession).
          setEntries((prev) => prev.map((e) => (e.id === entry.id ? { ...e, lastChatId: chatId } : e)));
          setActiveId(entry.id);
        }
        setShowForm(false);
        setSidebarOpen(false);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    // Messages wait until the page says it listens, else until it loaded.
    navigator.serviceWorker.startMessages?.();
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  // --- Render ---

  const shouldShowForm = showForm || entries.length === 0 || !activeEntry;
  const showSidebar = !shouldShowForm && activeBridge;

  return (
    <div className="remote-product">
      {entries.length > 0 && (
        <ConnectionBar
          entries={entries}
          activeId={activeId}
          onSwitch={switchConnection}
          onRemove={removeConnection}
          onAdd={() => { setShowForm(true); setFormError(null); }}
          leftSlot={showSidebar ? <ChatSidebarToggle onClick={toggleSidebar} /> : undefined}
        />
      )}

      <div className="remote-product-body">
        {showSidebar && (
          <ChatSidebar
            bridge={activeBridge}
            chats={chatEntries}
            selectedId={selectedChatId}
            workspaceFolders={workspaceFolders}
            mobileOpen={sidebarOpen}
            onMobileClose={() => setSidebarOpen(false)}
            trust={trust}
            onToggleTrust={handleToggleTrust}
            pushState={pushState}
            onTogglePush={handleTogglePush}
            pushKinds={pushKinds}
            onPushKindsChange={handlePushKindsChange}
          />
        )}

        <div className="remote-product-content">
          {shouldShowForm ? (
            <ConnectForm
              onConnect={(host, password, protocol) => addConnection(host, password, protocol)}
              onDiscover={(host, password, protocol) => discoverConnections(host, password, protocol)}
              isConnecting={formConnecting}
              error={formError}
              discovery={discovery}
            />
          ) : (
            <RemoteSession
              key={activeEntry.id}
              host={activeEntry.host}
              password={activeEntry.password}
              protocol={activeEntry.protocol}
              lastChatId={activeEntry.lastChatId}
              onStatusChange={(status, error) =>
                handleStatusChange(activeEntry.id, status, error)
              }
              onBridgeChange={handleBridgeChange}
            />
          )}
        </div>
      </div>
    </div>
  );
}
