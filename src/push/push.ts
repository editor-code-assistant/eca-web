/**
 * Web Push: this device told when a chat needs the user, as the desktop app does.
 *
 * Three parts take part:
 *  - the service worker (public/sw.js), registered once per connection, each
 *    under its own scope (`/push/<connection id>/`, see pushScope);
 *  - the browser's push subscription, one per registration, bound to the
 *    VAPID key of that connection's server (each ECA server has its own);
 *  - the server's subscription store, through EcaRemoteApi.
 *
 * So each connection has its own subscription, and its own kinds: turning
 * notifications on or off for one leaves the others as they are.
 */

import type { EcaRemoteApi } from '../bridge/api';

/**
 * `unavailable`: the connected ECA doesn't offer push (it predates it).
 * `homescreen`: iOS gives push only to the app added to the Home Screen.
 */
export type PushState = 'unsupported' | 'homescreen' | 'unavailable' | 'denied' | 'off' | 'on' | 'pending';

/** Push kinds the server can emit, in display order. Must match the server's
 *  `kind` values (eca.modules.remote.messenger). */
export const PUSH_KINDS = ['finished', 'approval', 'question'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** What each kind tells, worded as the desktop app's notification settings. */
export const PUSH_KIND_LABELS: Record<PushKind, string> = {
  finished: 'A background chat finishes',
  approval: 'A chat needs your approval',
  question: 'A chat asks you a question',
};

const kindsKey = (connectionId: string) => `eca-push-kinds:${connectionId}`;

function onlyKinds(kinds: unknown[]): PushKind[] {
  return kinds.filter((k): k is PushKind =>
    typeof k === 'string' && (PUSH_KINDS as readonly string[]).includes(k));
}

/** The kinds this device chose for a connection, or null when it hasn't chosen yet. */
export function loadPushKinds(connectionId: string): PushKind[] | null {
  try {
    const raw = localStorage.getItem(kindsKey(connectionId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? onlyKinds(parsed) : null;
  } catch {
    return null;
  }
}

export function savePushKinds(connectionId: string, kinds: PushKind[]): void {
  localStorage.setItem(kindsKey(connectionId), JSON.stringify(kinds));
}

/** Forgets a removed connection's kinds. */
export function clearPushKinds(connectionId: string): void {
  localStorage.removeItem(kindsKey(connectionId));
}

/**
 * The connection's kinds: this device's choice, else the server's defaults,
 * else all of them. `chosen` is false for that last fallback (the server
 * didn't tell), which isn't worth saving. Saves nothing itself: the caller
 * saves them once the server took them.
 */
export async function resolvePushKinds(api: EcaRemoteApi, connectionId: string): Promise<{ kinds: PushKind[]; chosen: boolean }> {
  const local = loadPushKinds(connectionId);
  if (local) return { kinds: local, chosen: true };
  try {
    const { kinds } = await api.pushConfig();
    return { kinds: onlyKinds(kinds), chosen: true };
  } catch {
    return { kinds: [...PUSH_KINDS], chosen: false };
  }
}

// ---------------------------------------------------------------------------
// Ordering of requests (the toggle, checks and kinds of the page)
// ---------------------------------------------------------------------------

/**
 * Hands out request tokens: a token tells whether its request is still the
 * latest started, so an earlier one ending late changes nothing.
 */
export function latestRequests(): () => () => boolean {
  let latest = 0;
  return () => {
    const mine = ++latest;
    return () => mine === latest;
  };
}

/** Runs tasks one after the other per key (a connection): a later one can't end first. */
export function serialPerKey(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return (key, task) => {
    const run = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(task);
    tails.set(key, run);
    void run.finally(() => { if (tails.get(key) === run) tails.delete(key); }).catch(() => {});
    return run;
  };
}

// ---------------------------------------------------------------------------
// The service worker and the page (public/sw.js uses the same strings)
// ---------------------------------------------------------------------------

/**
 * The service worker asks an open page, over a MessageChannel, which chat
 * it shows: a notification about the chat the user is looking at shows
 * nothing, as in the desktop app. The page answers `ViewingReply`.
 */
export const SW_VIEWING = 'eca-push:viewing';
/** The service worker tells the page to open a chat (a notification was clicked). */
export const SW_OPEN_CHAT = 'eca-push:open-chat';

export interface ViewingReply {
  chatId: string | null;
  /** The page is in front: the tab focused and visible. */
  visible: boolean;
}

/** A chat to open, from a clicked notification (a message or a link). */
export interface ChatLink {
  chatId: string;
  /** The id of the connection whose registration got the push. */
  connection: string | null;
  /** The server's host, as it tells it: matched when the connection isn't known. */
  host: string | null;
}

/**
 * The connection a push is about. The server tells its own host and port
 * (`exp.example:7779`); behind a proxy the client connects to another one
 * (`exp.example`), so the same hostname matches when the host doesn't.
 */
export function connectionForHost<T extends { host: string }>(entries: T[], host: string | null | undefined): T | undefined {
  if (!host) return undefined;
  const hostname = (h: string) => h.toLowerCase().replace(/^https?:\/\//, '').split(':')[0];
  return entries.find((e) => e.host.toLowerCase() === host.toLowerCase())
    ?? entries.find((e) => hostname(e.host) === hostname(host));
}

/** The connection a clicked notification is about: by id, else by host. */
export function connectionForLink<T extends { id: string; host: string }>(entries: T[], link: ChatLink): T | undefined {
  return entries.find((e) => e.id === link.connection) ?? connectionForHost(entries, link.host);
}

/**
 * The chat a clicked notification opens when no ECA tab was open: the
 * service worker opens `/?chat=<id>&connection=<id>&server=<host>`.
 */
export function chatLinkFromSearch(search: string): ChatLink | null {
  const params = new URLSearchParams(search);
  const chatId = params.get('chat');
  if (!chatId) return null;
  return { chatId, connection: params.get('connection'), host: params.get('server') };
}

/** Removes the chat link from the address bar, leaving the other parameters. */
export function clearChatLink(): void {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('chat')) return;
  for (const key of ['chat', 'connection', 'server']) params.delete(key);
  const rest = params.toString();
  window.history.replaceState({}, '', window.location.pathname + (rest ? `?${rest}` : ''));
}

/**
 * The connections and the active one once a chat link applies: its
 * connection becomes active, on its chat. Unchanged when no connection
 * matches. Computed before the first render, so the session connects on
 * that chat rather than on the one shown last.
 */
export function applyChatLink<T extends { id: string; host: string; lastChatId?: string }>(
  entries: T[], activeId: string | null, link: ChatLink | null,
): { entries: T[]; activeId: string | null } {
  const entry = link ? connectionForLink(entries, link) : undefined;
  if (!link || !entry) return { entries, activeId };
  return {
    entries: entries.map((e) => (e.id === entry.id ? { ...e, lastChatId: link.chatId } : e)),
    activeId: entry.id,
  };
}

// ---------------------------------------------------------------------------
// Browser support
// ---------------------------------------------------------------------------

/** True when the browser has the APIs required for web push. */
export function isPushSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** iOS Safari outside the Home Screen app (standalone), where push isn't offered. */
export function needsHomeScreen(): boolean {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return false;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = (navigator as { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches === true;
  return ios && !standalone;
}

/** Decode a base64url VAPID key into the Uint8Array the PushManager expects. */
function base64UrlToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(normalized);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------
// One registration per connection
// ---------------------------------------------------------------------------

const SW_URL = '/sw.js';

/** The scope of a connection's registration; sw.js reads the id back from it. */
export function pushScope(connectionId: string): string {
  return `/push/${encodeURIComponent(connectionId)}/`;
}

const scopePath = (reg: ServiceWorkerRegistration) => new URL(reg.scope).pathname;

/** The connection id of a registration's scope, null for other scopes. */
function scopeConnection(reg: ServiceWorkerRegistration): string | null {
  const match = scopePath(reg).match(/^\/push\/([^/]+)\/$/);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * The connection's registration, if any. Looked up by its exact scope:
 * getRegistration(url) would also answer a registration of a wider scope.
 */
async function registrationFor(connectionId: string): Promise<ServiceWorkerRegistration | undefined> {
  const regs = await navigator.serviceWorker.getRegistrations();
  return regs.find((reg) => scopePath(reg) === pushScope(connectionId));
}

/** How long the service worker has to install and activate. */
export const ACTIVATION_TIMEOUT_MS = 10_000;

/**
 * Waits for the registration's worker to be active: subscribing needs it.
 * `navigator.serviceWorker.ready` can't tell, as it waits for a worker
 * controlling this page, and no connection's scope covers it.
 */
export function whenActive(reg: ServiceWorkerRegistration, timeoutMs = ACTIVATION_TIMEOUT_MS): Promise<ServiceWorkerRegistration> {
  if (reg.active) return Promise.resolve(reg);
  const worker = reg.installing ?? reg.waiting;
  if (!worker) return Promise.reject(new Error('The service worker did not install'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The service worker took too long to start')), timeoutMs);
    worker.addEventListener('statechange', () => {
      if (worker.state === 'activated') {
        clearTimeout(timer);
        resolve(reg);
      } else if (worker.state === 'redundant') {
        clearTimeout(timer);
        reject(new Error('The service worker did not install'));
      }
    });
  });
}

/**
 * Checks for a new sw.js for the connection's registration, best effort.
 * The browser does it on navigations within the scope, and none happen in
 * `/push/<id>/`: without this, a registration would keep its first version.
 */
export async function refreshPushRegistration(connectionId: string): Promise<void> {
  if (!isPushSupported()) return;
  try {
    await (await registrationFor(connectionId))?.update();
  } catch (err) {
    console.warn('[push] checking for a new service worker failed:', err);
  }
}

/**
 * Removes the registrations of connections no longer here (removed in
 * another tab, or while their removal failed), with their subscriptions.
 * Their servers can't be told: they drop them once the push service
 * answers they're gone. Returns the ids removed.
 */
export async function sweepPushRegistrations(connectionIds: string[]): Promise<string[]> {
  if (!isPushSupported()) return [];
  const removed: string[] = [];
  try {
    for (const reg of await navigator.serviceWorker.getRegistrations()) {
      const id = scopeConnection(reg);
      if (id === null || connectionIds.includes(id)) continue;
      await forget(reg);
      removed.push(id);
    }
  } catch (err) {
    console.warn('[push] removing unused service workers failed:', err);
  }
  return removed;
}

/** The connection's push state, without prompting the user. */
export async function currentPushState(connectionId: string): Promise<PushState> {
  if (!isPushSupported()) return needsHomeScreen() ? 'homescreen' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  if (Notification.permission !== 'granted') return 'off';
  try {
    const reg = await registrationFor(connectionId);
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    return sub ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

/**
 * Whether the connected ECA offers push: older ones answer 404 on
 * `/push/config`. Unknown failures (network) count as offered, so the
 * toggle stays usable and tells the real error when used.
 */
export async function isPushAvailable(api: EcaRemoteApi): Promise<boolean> {
  try {
    await api.pushConfig();
    return true;
  } catch (err) {
    return (err as { status?: number })?.status !== 404;
  }
}

/**
 * Turns push on for a connection: asks for the permission, subscribes the
 * connection's registration with its server's key, and registers that
 * subscription with the server. When that fails (the server doesn't take
 * it, the worker doesn't start), the subscription is dropped again and the
 * error thrown: the toggle shows OFF. When the connection was removed
 * meanwhile (`stillWanted`), it's turned off again.
 */
export async function enablePush(api: EcaRemoteApi, connectionId: string, stillWanted: () => boolean = () => true): Promise<PushState> {
  if (!isPushSupported()) return needsHomeScreen() ? 'homescreen' : 'unsupported';

  // First thing after the tap: Firefox only prompts from the user's gesture.
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    return Notification.permission === 'denied' ? 'denied' : 'off';
  }

  const reg = await navigator.serviceWorker.register(SW_URL, { scope: pushScope(connectionId) });
  try {
    await whenActive(reg);
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await api.pushVapidPublicKey();
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(publicKey) as BufferSource,
      });
    }
    const { kinds, chosen } = await resolvePushKinds(api, connectionId);
    await api.pushSubscribe({ ...sub.toJSON(), prefs: { kinds } });
    if (!stillWanted()) return await disablePush(api, connectionId);
    if (chosen) savePushKinds(connectionId, kinds);
    return 'on';
  } catch (err) {
    await forget(reg);
    throw err;
  }
}

/**
 * Tells the connection's server which kinds this device wants, re-registering
 * its subscription (the server replaces it, keyed by endpoint). Saves them
 * once the server took them, unless `save` is false (a fallback, not a
 * choice). False when the connection has no subscription.
 */
export async function updatePushKinds(
  api: EcaRemoteApi, connectionId: string, kinds: PushKind[], { save = true } = {},
): Promise<boolean> {
  if (!isPushSupported()) return false;
  const reg = await registrationFor(connectionId);
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (sub) await api.pushSubscribe({ ...sub.toJSON(), prefs: { kinds } });
  if (save) savePushKinds(connectionId, kinds);
  return !!sub;
}

/** Unsubscribes the registration and removes it, best effort. */
async function forget(reg: ServiceWorkerRegistration): Promise<void> {
  try {
    const sub = await reg.pushManager.getSubscription();
    await sub?.unsubscribe();
  } catch (err) {
    console.warn('[push] unsubscribing failed:', err);
  }
  try {
    await reg.unregister();
  } catch (err) {
    console.warn('[push] removing the service worker failed:', err);
  }
}

/**
 * Turns push off for a connection (also when it's removed): removes the
 * subscription from its server, unsubscribes and removes the connection's
 * registration. Best effort: always ends in 'off'.
 */
export async function disablePush(api: EcaRemoteApi, connectionId: string): Promise<PushState> {
  if (!isPushSupported()) return needsHomeScreen() ? 'homescreen' : 'unsupported';
  try {
    const reg = await registrationFor(connectionId);
    if (!reg) return 'off';
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      try {
        await api.pushUnsubscribe(sub.endpoint);
      } catch (err) {
        console.warn('[push] the server did not remove the subscription (continuing):', err);
      }
    }
    await forget(reg);
  } catch (err) {
    console.warn('[push] turning notifications off failed:', err);
  }
  return 'off';
}

/** A removed connection: its push turned off, and its kinds forgotten. */
export async function forgetConnectionPush(api: EcaRemoteApi, connectionId: string): Promise<void> {
  clearPushKinds(connectionId);
  await disablePush(api, connectionId);
}
