/**
 * ECA web-push service worker.
 *
 * The page registers it once per connection, under the scope
 * `/push/<connection id>/` (see pushScope in src/push/push.ts), so each
 * connection has its own push subscription, bound to its server's key. No
 * page is in those scopes: the worker reaches the ECA pages as uncontrolled
 * clients, which it can still message, focus and open.
 *
 * The ECA remote server pushes when a chat needs the user: `finished`,
 * `approval` (a tool call waits on it) or `question`. The payload is
 * {chatId, kind, title?, workspace?, detail?, host?}. As in the desktop app:
 *   - the user is looking at that chat (an ECA tab in front shows it):
 *     a silent notification, closed after a few seconds (see the push
 *     handler for why one is shown at all);
 *   - otherwise a notification, worded as the desktop app's; clicking it
 *     brings ECA back on the chat.
 * The page side is src/push/push.ts (same message types).
 */

const SW_VIEWING = 'eca-push:viewing';
const SW_OPEN_CHAT = 'eca-push:open-chat';

/** How long an open page has to say which chat it shows. */
const VIEWING_TIMEOUT_MS = 500;
/** How long the silent notification about the chat looked at stays open (see the push handler). */
const SILENT_OPEN_MS = 5000;
const MAX_TITLE = 80;

function clip(text, max = MAX_TITLE) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Title and body of the notification, as the desktop app's `systemText`. */
function notificationText({ kind, title, workspace, detail }) {
  const where = workspace ? ` · ${workspace}` : '';
  const what = detail ? ` — ${detail}` : '';
  switch (kind) {
    case 'finished':
      return { title: clip(title || 'Chat finished'), body: workspace ? `Done in ${workspace}.` : 'Done.' };
    case 'approval':
      return { title: 'ECA needs your approval', body: `${clip(title || 'A chat', 60)}${where}${what}` };
    case 'question':
      return { title: 'ECA has a question for you', body: `${clip(title || 'A chat', 60)}${where}${what}` };
    default:
      return { title: 'ECA', body: clip(title || 'A chat needs you') };
  }
}

/** The id of the connection this registration is for, from its scope. */
function connectionId() {
  const match = new URL(self.registration.scope).pathname.match(/^\/push\/([^/]+)\/$/);
  return match ? decodeURIComponent(match[1]) : null;
}

/** Asks an open page which chat it shows; null when it doesn't answer. */
function askViewing(client) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const done = (reply) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(reply);
    };
    const timer = setTimeout(() => done(null), VIEWING_TIMEOUT_MS);
    channel.port1.onmessage = (e) => done(e.data);
    try {
      client.postMessage({ type: SW_VIEWING }, [channel.port2]);
    } catch (_) {
      done(null); // A page going away: it shows nothing.
    }
  });
}

/**
 * Whether an ECA page in front shows this chat (see ViewingReply in
 * push.ts). Chat ids are UUIDs, unique across servers: the id alone tells.
 */
async function viewing(chatId) {
  const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  const replies = await Promise.all(all
    .filter((client) => client.visibilityState === 'visible')
    .map(askViewing));
  return replies.some((reply) => reply && reply.visible && reply.chatId === chatId);
}

// A new version (found by the page's registration.update(), see
// refreshPushRegistration in push.ts) takes over at once instead of
// waiting: an old one would word and route notifications the old way.
// No clients.claim(): no page is in a connection's scope to control.
self.addEventListener('install', () => self.skipWaiting());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Closes the silent notification `silentId` names, not a newer one with its tag. */
async function closeSilent(tag, silentId) {
  try {
    const shown = await self.registration.getNotifications({ tag });
    shown
      .filter((notification) => notification.data && notification.data.silentId === silentId)
      .forEach((notification) => notification.close());
  } catch (_) {
    // Left open: the user closes it, or a newer one about the chat replaces it.
  }
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = (event.data && event.data.json()) || {};
  } catch (_) {
    data = {};
  }
  data = { ...data, connection: connectionId() };

  event.waitUntil((async () => {
    const silent = !!data.chatId && await viewing(data.chatId);
    const { title, body } = notificationText(data);
    // One per chat: a newer one replaces the older (an approval given, then
    // the chat finished), and alerts again.
    const tag = `${data.connection || ''}/${data.chatId || 'eca'}`;
    // A push must always show a notification: Safari revokes the
    // subscription after 3 pushes that show none, and Firefox counts one
    // against a quota unless a notification of the site is still open about
    // 3 s after the push. About the chat the user is looking at, as the
    // desktop app shows nothing, it shows silently, stays 5 s, then closes.
    // Known caveat: it can still be seen in that time (on the lock screen,
    // in the notification list), and whether Safari counts it is unclear.
    const silentId = silent ? `${Date.now()}-${Math.random()}` : undefined;
    await self.registration.showNotification(title, {
      body,
      tag,
      renotify: !silent,
      silent,
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      data: silent ? { ...data, silentId } : data,
    });
    if (silent) {
      await sleep(SILENT_OPEN_MS);
      await closeSilent(tag, silentId);
    }
  })());
});

// No `pushsubscriptionchange` handler: subscribing again needs the
// server's key and telling the server, which the page does when it opens
// (it registers the connection's subscription again on connect).

/** Opens ECA on the chat: see chatLinkFromSearch in push.ts. */
function openEca({ chatId, connection, host }) {
  const params = new URLSearchParams();
  if (chatId) params.set('chat', chatId);
  if (chatId && connection) params.set('connection', connection);
  if (chatId && host) params.set('server', host);
  const query = params.toString();
  return clients.openWindow ? clients.openWindow(query ? `/?${query}` : '/') : null;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil((async () => {
    const all = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    // An open ECA tab, the one in front first: bring it back on the chat.
    const client = all.find((c) => c.focused) || all.find((c) => c.visibilityState === 'visible') || all[0];
    if (!client) {
      await openEca(data);
      return;
    }
    if (data.chatId) {
      client.postMessage({
        type: SW_OPEN_CHAT,
        chatId: data.chatId,
        connection: data.connection || null,
        host: data.host || null,
      });
    }
    try {
      await client.focus();
    } catch (_) {
      // The browser didn't let it take focus: open ECA on the chat instead.
      await openEca(data);
    }
  })());
});
