// Run with: node --test tests/push.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
let vite;
let push;

before(async () => {
  vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  push = await vite.ssrLoadModule('/src/push/push.ts');
});

after(async () => { await vite?.close(); });

// ── Fake browser globals for the page side ──

const GLOBALS = ['window', 'navigator', 'Notification', 'localStorage'];
let saved;

beforeEach(() => {
  saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
});

afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

function setGlobal(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function fakeStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  setGlobal('localStorage', {
    getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k),
  });
  return store;
}

/**
 * A browser with push: service-worker registrations by scope, each with its
 * push subscription, and the notification permission.
 */
function fakeBrowser({ permission = 'granted', answer = 'granted', installing = false, neverActive = false } = {}) {
  const registrations = [];

  function subscription(reg) {
    const sub = {
      endpoint: `https://push.example${new URL(reg.scope).pathname}`,
      unsubscribed: false,
      toJSON: () => ({ endpoint: sub.endpoint, keys: { p256dh: 'p', auth: 'a' } }),
      async unsubscribe() {
        sub.unsubscribed = true;
        if (reg.sub === sub) reg.sub = null;
        return true;
      },
    };
    return sub;
  }

  function registration(scope) {
    const reg = {
      scope: `https://eca.example${scope}`,
      active: installing || neverActive ? null : { state: 'activated' },
      installing: null,
      sub: null,
      unregistered: false,
      updates: 0,
      async update() { reg.updates++; },
      pushManager: {
        getSubscription: async () => reg.sub,
        subscribe: async (options) => {
          if (!reg.active) throw new Error('no active service worker');
          reg.subscribedWith = options;
          reg.sub = subscription(reg);
          return reg.sub;
        },
      },
      async unregister() {
        reg.unregistered = true;
        registrations.splice(registrations.indexOf(reg), 1);
        return true;
      },
    };
    if (installing || neverActive) {
      const worker = {
        state: 'installing',
        addEventListener(_type, listener) {
          if (neverActive) return;
          setTimeout(() => { worker.state = 'activated'; reg.active = worker; reg.installing = null; listener(); }, 5);
        },
      };
      reg.installing = worker;
      reg.worker = worker;
    }
    return reg;
  }

  const serviceWorker = {
    registered: [],
    async register(url, { scope }) {
      serviceWorker.registered.push([url, scope]);
      let reg = registrations.find((r) => new URL(r.scope).pathname === scope);
      if (!reg) {
        reg = registration(scope);
        registrations.push(reg);
      }
      return reg;
    },
    getRegistrations: async () => [...registrations],
  };

  const notification = {
    permission,
    requestPermission: async () => { notification.permission = answer; return answer; },
  };
  setGlobal('navigator', { serviceWorker, userAgent: 'Node', platform: 'Linux', maxTouchPoints: 0 });
  setGlobal('Notification', notification);
  setGlobal('window', { PushManager: {}, Notification: notification, matchMedia: () => ({ matches: false }) });
  fakeStorage();

  /** A registration subscribed already, as left by an earlier visit. */
  const subscribed = (scope) => {
    const reg = registration(scope);
    reg.sub = subscription(reg);
    registrations.push(reg);
    return reg;
  };
  const at = (scope) => registrations.find((r) => new URL(r.scope).pathname === scope);
  return { serviceWorker, notification, registrations, subscribed, at };
}

/** The connected server's push API, recording what it was asked. */
function fakeApi({ config = { kinds: ['approval', 'question'] }, configError, subscribeError } = {}) {
  const calls = [];
  return {
    calls,
    pushConfig: async () => {
      calls.push(['config']);
      if (configError) throw configError;
      return config;
    },
    pushVapidPublicKey: async () => { calls.push(['key']); return { publicKey: 'AQID' }; },
    pushSubscribe: async (body) => {
      calls.push(['subscribe', body]);
      if (subscribeError) throw subscribeError;
    },
    pushUnsubscribe: async (endpoint) => { calls.push(['unsubscribe', endpoint]); },
  };
}

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

// ── Links and connections ──

test('a push finds its connection by host, else by hostname behind a proxy', () => {
  const entries = [{ id: 'lan', host: '192.168.1.2:7777' }, { id: 'exp', host: 'exp.example' }, { id: 'other', host: 'exp.example:7780' }];
  assert.equal(push.connectionForHost(entries, 'exp.example:7780').id, 'other', 'the same host first');
  assert.equal(push.connectionForHost(entries, 'exp.example:7779').id, 'exp', 'then the same hostname');
  assert.equal(push.connectionForHost(entries, 'elsewhere.example:7777'), undefined);
  assert.equal(push.connectionForHost(entries, null), undefined);
});

test('a clicked notification finds its connection by id, and by host only when the id is unknown', () => {
  const entries = [{ id: 'a', host: 'exp.example:7779' }, { id: 'b', host: 'other.example' }];
  assert.equal(push.connectionForLink(entries, { chatId: 'c1', connection: 'b', host: 'exp.example:7779' }).id, 'b');
  assert.equal(push.connectionForLink(entries, { chatId: 'c1', connection: 'gone', host: 'exp.example:7779' }).id, 'a');
  assert.equal(push.connectionForLink(entries, { chatId: 'c1', connection: 'gone', host: 'elsewhere.example' }), undefined);
});

test('a link opens its connection on its chat before the first render, and leaves the rest', () => {
  const entries = [{ id: 'a', host: 'exp.example', lastChatId: 'old' }, { id: 'b', host: 'other.example', lastChatId: 'older' }];
  const opened = push.applyChatLink(entries, 'b', { chatId: 'c1', connection: 'a', host: null });
  assert.equal(opened.activeId, 'a');
  assert.deepEqual(opened.entries.map((e) => e.lastChatId), ['c1', 'older']);

  const unknown = push.applyChatLink(entries, 'b', { chatId: 'c1', connection: 'gone', host: 'elsewhere.example' });
  assert.equal(unknown.activeId, 'b', 'a connection no longer here leaves the active one on its chat');
  assert.equal(unknown.entries, entries);
  assert.deepEqual(push.applyChatLink(entries, 'b', null), { entries, activeId: 'b' });
});

test('a clicked notification\'s link is read from the address, then removed from it alone', () => {
  assert.deepEqual(push.chatLinkFromSearch('?chat=c1&connection=a&server=exp.example%3A7779&lang=en'),
    { chatId: 'c1', connection: 'a', host: 'exp.example:7779' });
  assert.deepEqual(push.chatLinkFromSearch('?chat=c1'), { chatId: 'c1', connection: null, host: null });
  assert.equal(push.chatLinkFromSearch('?lang=en'), null);

  const replaced = [];
  setGlobal('window', {
    location: { search: '?chat=c1&connection=a&server=exp.example&lang=en', pathname: '/' },
    history: { replaceState: (_s, _t, url) => replaced.push(url) },
  });
  push.clearChatLink();
  window.location.search = '?lang=en';
  push.clearChatLink();
  assert.deepEqual(replaced, ['/?lang=en']);
});

// ── Kinds ──

test('each connection has its own kinds, loaded without unknown ones', () => {
  fakeStorage({
    'eca-push-kinds:conn-a': JSON.stringify(['question', 'bogus', 'finished']),
    'eca-push-kinds:conn-b': '{"not":"a list"}',
  });
  assert.deepEqual(push.loadPushKinds('conn-a'), ['question', 'finished']);
  assert.equal(push.loadPushKinds('conn-b'), null);
  assert.equal(push.loadPushKinds('conn-c'), null);
  push.savePushKinds('conn-c', ['approval']);
  assert.deepEqual(push.loadPushKinds('conn-c'), ['approval']);
  assert.deepEqual(push.loadPushKinds('conn-a'), ['question', 'finished']);
  push.clearPushKinds('conn-c');
  assert.equal(push.loadPushKinds('conn-c'), null);
});

test('a connection without a choice takes its server\'s kinds, or all when it can\'t tell, and saves none', async () => {
  const store = fakeStorage();
  assert.deepEqual(await push.resolvePushKinds(fakeApi({ config: { kinds: ['approval', 'bogus'] } }), 'conn-a'),
    { kinds: ['approval'], chosen: true });
  assert.deepEqual(await push.resolvePushKinds(fakeApi({ configError: new Error('Failed to fetch') }), 'conn-a'),
    { kinds: ['finished', 'approval', 'question'], chosen: false });
  assert.equal(store.size, 0);
  push.savePushKinds('conn-a', ['question']);
  assert.deepEqual(await push.resolvePushKinds(fakeApi({ configError: new Error('unused') }), 'conn-a'),
    { kinds: ['question'], chosen: true });
});

test('a late request knows it is no longer the latest', () => {
  const start = push.latestRequests();
  const first = start();
  assert.equal(first(), true);
  const second = start();
  assert.equal(first(), false);
  assert.equal(second(), true);
});

test('what reaches one connection\'s server goes in order, other connections\' don\'t wait', async () => {
  const queue = push.serialPerKey();
  const order = [];
  let release;
  const slow = queue('a', () => new Promise((resolve) => { release = resolve; }).then(() => order.push('a1')));
  const failing = queue('a', async () => { order.push('a2'); throw new Error('refused'); });
  const after = queue('a', async () => order.push('a3'));
  await queue('b', async () => order.push('b1'));
  assert.deepEqual(order, ['b1']);
  release();
  await slow;
  await assert.rejects(failing, /refused/);
  await after;
  assert.deepEqual(order, ['b1', 'a1', 'a2', 'a3'], 'a failure doesn\'t stop the next');
});

test('only a server answering 404 lacks push: other failures leave the toggle usable', async () => {
  assert.equal(await push.isPushAvailable(fakeApi()), true);
  assert.equal(await push.isPushAvailable(fakeApi({ configError: httpError(404) })), false);
  assert.equal(await push.isPushAvailable(fakeApi({ configError: httpError(500) })), true);
  assert.equal(await push.isPushAvailable(fakeApi({ configError: new Error('Failed to fetch') })), true);
});

// ── One registration per connection ──

test('enabling a connection subscribes its own registration with its server\'s key', async () => {
  const browser = fakeBrowser({ permission: 'default' });
  const api = fakeApi();
  assert.equal(await push.enablePush(api, 'conn-a'), 'on');
  assert.deepEqual(browser.serviceWorker.registered, [['/sw.js', '/push/conn-a/']]);
  const reg = browser.at('/push/conn-a/');
  assert.deepEqual([...reg.subscribedWith.applicationServerKey], [1, 2, 3]);
  assert.equal(reg.subscribedWith.userVisibleOnly, true);
  assert.deepEqual(api.calls.at(-1), ['subscribe', {
    endpoint: 'https://push.example/push/conn-a/', keys: { p256dh: 'p', auth: 'a' }, prefs: { kinds: ['approval', 'question'] },
  }]);
  assert.deepEqual(push.loadPushKinds('conn-a'), ['approval', 'question'], 'saved once the server took them');
  assert.equal(push.loadPushKinds('conn-b'), null);
  assert.equal(await push.currentPushState('conn-a'), 'on');
  assert.equal(await push.currentPushState('conn-b'), 'off', 'another connection has its own');
});

test('enabling waits for the connection\'s worker to be active before subscribing', async () => {
  const browser = fakeBrowser({ installing: true });
  assert.equal(await push.enablePush(fakeApi(), 'conn-a'), 'on');
  assert.ok(browser.at('/push/conn-a/').sub);
});

test('a connection whose server refuses the subscription ends off, unsubscribed and unregistered', async () => {
  const browser = fakeBrowser();
  const api = fakeApi({ subscribeError: httpError(500) });
  await assert.rejects(push.enablePush(api, 'conn-a'), /HTTP 500/);
  assert.equal(browser.registrations.length, 0);
  assert.equal(await push.currentPushState('conn-a'), 'off');
  assert.equal(push.loadPushKinds('conn-a'), null, 'kinds not saved');
});

test('enabling while the server can\'t tell its kinds sends all, and saves no choice', async () => {
  fakeBrowser();
  const api = fakeApi({ configError: new Error('Failed to fetch') });
  assert.equal(await push.enablePush(api, 'conn-a'), 'on');
  assert.deepEqual(api.calls.at(-1)[1].prefs, { kinds: ['finished', 'approval', 'question'] });
  assert.equal(push.loadPushKinds('conn-a'), null);
});

test('a connection removed while enabling ends off, unregistered and removed from its server', async () => {
  const browser = fakeBrowser();
  const api = fakeApi();
  assert.equal(await push.enablePush(api, 'conn-a', () => false), 'off');
  assert.equal(browser.registrations.length, 0);
  assert.deepEqual(api.calls.at(-1), ['unsubscribe', 'https://push.example/push/conn-a/']);
  assert.equal(push.loadPushKinds('conn-a'), null);
});

test('a service worker that doesn\'t start in ten seconds fails', async () => {
  const browser = fakeBrowser({ neverActive: true });
  const reg = await browser.serviceWorker.register('/sw.js', { scope: '/push/conn-a/' });
  await assert.rejects(push.whenActive(reg, 20), /took too long/);
  assert.equal(push.ACTIVATION_TIMEOUT_MS, 10_000);
});

test('a denied or dismissed permission registers nothing', async () => {
  let browser = fakeBrowser({ permission: 'default', answer: 'denied' });
  assert.equal(await push.enablePush(fakeApi(), 'conn-a'), 'denied');
  assert.equal(browser.registrations.length, 0);
  assert.equal(await push.currentPushState('conn-a'), 'denied');
  browser = fakeBrowser({ permission: 'default', answer: 'default' });
  assert.equal(await push.enablePush(fakeApi(), 'conn-a'), 'off');
  assert.equal(browser.registrations.length, 0);
});

test('a subscription shows on only while the permission is granted', async () => {
  const browser = fakeBrowser({ permission: 'default' });
  browser.subscribed('/push/conn-a/');
  assert.equal(await push.currentPushState('conn-a'), 'off');
  browser.notification.permission = 'granted';
  assert.equal(await push.currentPushState('conn-a'), 'on');
});

test('disabling a connection tells its server, unsubscribes and unregisters only its registration', async () => {
  const browser = fakeBrowser();
  const a = browser.subscribed('/push/conn-a/');
  const sub = a.sub;
  browser.subscribed('/push/conn-b/');
  const api = fakeApi();
  assert.equal(await push.disablePush(api, 'conn-a'), 'off');
  assert.deepEqual(api.calls, [['unsubscribe', 'https://push.example/push/conn-a/']]);
  assert.equal(sub.unsubscribed, true);
  assert.equal(a.unregistered, true);
  assert.equal(await push.currentPushState('conn-b'), 'on');
});

test('the kinds reach the connection\'s server, and are saved once it took them', async () => {
  const browser = fakeBrowser();
  browser.subscribed('/push/conn-a/');
  const api = fakeApi();
  assert.equal(await push.updatePushKinds(api, 'conn-a', ['finished']), true);
  assert.deepEqual(api.calls[0][1].prefs, { kinds: ['finished'] });
  assert.deepEqual(push.loadPushKinds('conn-a'), ['finished']);

  await assert.rejects(push.updatePushKinds(fakeApi({ subscribeError: httpError(500) }), 'conn-a', ['question']));
  assert.deepEqual(push.loadPushKinds('conn-a'), ['finished'], 'a refused change is not saved');

  await push.updatePushKinds(api, 'conn-a', ['question'], { save: false });
  assert.deepEqual(api.calls.at(-1)[1].prefs, { kinds: ['question'] });
  assert.deepEqual(push.loadPushKinds('conn-a'), ['finished'], 'a fallback is sent, not saved');

  const idle = fakeApi();
  assert.equal(await push.updatePushKinds(idle, 'conn-b', ['question']), false, 'no subscription there');
  assert.deepEqual(idle.calls, []);
});

test('connecting checks for a new service worker for that connection only', async () => {
  const browser = fakeBrowser();
  const a = browser.subscribed('/push/conn-a/');
  const b = browser.subscribed('/push/conn-b/');
  await push.refreshPushRegistration('conn-a');
  await push.refreshPushRegistration('conn-c');
  assert.equal(a.updates, 1);
  assert.equal(b.updates, 0);
  a.update = async () => { throw new Error('offline'); };
  await push.refreshPushRegistration('conn-a');
});

test('removing a connection turns its push off and forgets its kinds', async () => {
  const browser = fakeBrowser();
  const a = browser.subscribed('/push/conn-a/');
  push.savePushKinds('conn-a', ['question']);
  const api = fakeApi();
  await push.forgetConnectionPush(api, 'conn-a');
  assert.deepEqual(api.calls, [['unsubscribe', 'https://push.example/push/conn-a/']]);
  assert.equal(a.unregistered, true);
  assert.equal(push.loadPushKinds('conn-a'), null);
});

test('on load, the registrations of connections no longer here are removed, with their subscriptions', async () => {
  const browser = fakeBrowser();
  const kept = browser.subscribed('/push/conn-a/');
  const orphan = browser.subscribed('/push/conn%20gone/');
  const sub = orphan.sub;
  browser.subscribed('/elsewhere/');
  assert.deepEqual(await push.sweepPushRegistrations(['conn-a']), ['conn gone']);
  assert.equal(sub.unsubscribed, true);
  assert.equal(kept.unregistered, false);
  assert.deepEqual(browser.registrations.map((r) => new URL(r.scope).pathname), ['/push/conn-a/', '/elsewhere/']);
});

test('iOS Safari outside the Home Screen asks to add ECA there', async () => {
  setGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 });
  setGlobal('window', { matchMedia: () => ({ matches: false }) });
  assert.equal(await push.currentPushState('conn-a'), 'homescreen');
  setGlobal('navigator', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux', maxTouchPoints: 0 });
  assert.equal(await push.currentPushState('conn-a'), 'unsupported');
});

test('ECA on the Home Screen, or an iPad passing for a Mac, is told apart', () => {
  const iPhone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
  setGlobal('window', { matchMedia: () => ({ matches: false }) });
  setGlobal('navigator', { userAgent: iPhone, platform: 'iPhone', maxTouchPoints: 5, standalone: true });
  assert.equal(push.needsHomeScreen(), false, 'navigator.standalone');
  setGlobal('navigator', { userAgent: iPhone, platform: 'iPhone', maxTouchPoints: 5 });
  setGlobal('window', { matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }) });
  assert.equal(push.needsHomeScreen(), false, 'display-mode: standalone');
  setGlobal('window', { matchMedia: () => ({ matches: false }) });
  setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 });
  assert.equal(push.needsHomeScreen(), true, 'an iPad');
  setGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 });
  assert.equal(push.needsHomeScreen(), false, 'a Mac');
});

// ── The service worker (public/sw.js), run with fake browser APIs ──

const SCOPE = 'https://eca.example/push/conn-a/';

/** How long sw.js keeps the silent notification open. */
const SILENT_OPEN_MS = 5000;

/**
 * Runs public/sw.js. Its wait before closing a silent notification ends at
 * once, unless `holdSilent`: then `releaseSilent()` ends it.
 */
function loadServiceWorker({ windows = [], scope = SCOPE, holdSilent = false, failGetNotifications = false } = {}) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const held = [];
  let skippedWaiting = 0;
  const context = {
    URL,
    URLSearchParams,
    MessageChannel,
    Date,
    Math,
    setTimeout: (fn, ms) => {
      if (ms !== SILENT_OPEN_MS) return setTimeout(fn, ms);
      if (holdSilent) held.push(fn);
      else fn();
      return 0;
    },
    clearTimeout,
    clients: {
      matchAll: async () => windows,
      openWindow: async (url) => { opened.push(url); },
    },
    self: {
      addEventListener: (type, fn) => { listeners[type] = fn; },
      skipWaiting: () => { skippedWaiting++; },
      registration: {
        scope,
        showNotification: async (title, options) => {
          shown.push({ title, ...options, closed: false });
        },
        getNotifications: async ({ tag }) => {
          if (failGetNotifications) throw new Error('getNotifications failed');
          return shown.filter((n) => n.tag === tag && !n.closed)
            .map((n) => ({ data: n.data, close() { n.closed = true; } }));
        },
      },
    },
  };
  vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), context);
  return {
    shown,
    opened,
    listeners,
    get skippedWaiting() { return skippedWaiting; },
    releaseSilent() { held.splice(0).forEach((fn) => fn()); },
    /** `data` is the payload, or a function standing for event.data.json. */
    push(data) {
      let done;
      const json = typeof data === 'function' ? data : () => data;
      listeners.push({ data: { json }, waitUntil: (p) => { done = p; } });
      return done;
    },
    pushWithoutData() {
      let done;
      listeners.push({ data: null, waitUntil: (p) => { done = p; } });
      return done;
    },
    async click(data) {
      let done;
      listeners.notificationclick({ notification: { data, close() {} }, waitUntil: (p) => { done = p; } });
      await done;
    },
  };
}

/** What the service worker posted, as plain data (it runs in another realm). */
const plain = (value) => JSON.parse(JSON.stringify(value));

/** A window client answering which chat it shows (never, with `reply` undefined). */
function windowClient({ reply, visibilityState = 'visible', focused = true, refuseFocus = false, answer, gone = false } = {}) {
  const messages = [];
  return {
    visibilityState,
    focused,
    messages,
    focusCalls: 0,
    async focus() {
      this.focusCalls++;
      if (refuseFocus) throw new Error('Not allowed to focus a window');
    },
    postMessage(message, ports) {
      if (gone) throw new Error('InvalidStateError');
      messages.push(message);
      if (!ports?.[0]) return;
      if (answer) answer(() => ports[0].postMessage(reply));
      else if (reply) ports[0].postMessage(reply);
    },
  };
}

let sw;
beforeEach(() => { sw = loadServiceWorker(); });

test('notifications are worded as the desktop app\'s, one per chat', async () => {
  await sw.push({ chatId: 'c1', kind: 'finished', title: 'Fix the build', workspace: 'eca' });
  await sw.push({ chatId: 'c1', kind: 'approval', title: 'Fix the build', workspace: 'eca', detail: 'Run the tests' });
  await sw.push({ chatId: 'c2', kind: 'question', workspace: 'eca', detail: 'Which branch?' });
  await sw.push({ chatId: 'c3', kind: 'finished' });
  assert.deepEqual(sw.shown.map(({ title, body }) => [title, body]), [
    ['Fix the build', 'Done in eca.'],
    ['ECA needs your approval', 'Fix the build · eca — Run the tests'],
    ['ECA has a question for you', 'A chat · eca — Which branch?'],
    ['Chat finished', 'Done.'],
  ]);
  assert.deepEqual(sw.shown.map((n) => n.tag), ['conn-a/c1', 'conn-a/c1', 'conn-a/c2', 'conn-a/c3'],
    'a newer one replaces the older about the same chat');
  assert.ok(sw.shown.every((n) => n.renotify && !n.silent && !n.closed && n.icon === '/icon-192.png' && n.badge));
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test('a push about the chat the user is looking at shows silently, stays a while, then closes', async () => {
  const page = windowClient({ reply: { chatId: 'c1', visible: true } });
  sw = loadServiceWorker({ windows: [page], holdSilent: true });
  const pushed = sw.push({ chatId: 'c1', kind: 'finished', host: 'exp.example:7779' });
  await tick();
  assert.equal(sw.shown.length, 1, 'never a push without a notification: browsers revoke those');
  assert.equal(sw.shown[0].silent, true);
  assert.equal(sw.shown[0].renotify, false);
  assert.equal(sw.shown[0].closed, false, 'open past the browsers\' check');
  sw.releaseSilent();
  await pushed;
  assert.equal(sw.shown[0].closed, true);
  assert.deepEqual(plain(page.messages), [{ type: 'eca-push:viewing' }]);

  await sw.push({ chatId: 'c2', kind: 'finished', host: 'exp.example:7779' });
  assert.equal(sw.shown[1].silent, false, 'another chat notifies');
  assert.equal(sw.shown[1].closed, false);
});

test('closing the silent notification leaves a newer one about the chat', async () => {
  let viewingC1 = true;
  const page = windowClient({ answer: (send) => send() });
  page.postMessage = (message, ports) => ports?.[0]?.postMessage({ chatId: viewingC1 ? 'c1' : null, visible: true });
  sw = loadServiceWorker({ windows: [page], holdSilent: true });
  const silent = sw.push({ chatId: 'c1', kind: 'approval' });
  await tick();
  viewingC1 = false; // The user moved on; the chat finishes.
  await sw.push({ chatId: 'c1', kind: 'finished' });
  sw.releaseSilent();
  await silent;
  assert.deepEqual(sw.shown.map((n) => [n.tag, n.silent, n.closed]), [['conn-a/c1', true, true], ['conn-a/c1', false, false]]);
});

test('a notification left open when they can\'t be listed doesn\'t fail the push', async () => {
  sw = loadServiceWorker({ windows: [windowClient({ reply: { chatId: 'c1', visible: true } })], failGetNotifications: true });
  await sw.push({ chatId: 'c1', kind: 'finished' });
  assert.equal(sw.shown[0].silent, true);
});

test('a page that can\'t be asked counts as not looking at the chat', async () => {
  sw = loadServiceWorker({ windows: [windowClient({ gone: true }), windowClient({ reply: { chatId: 'c9', visible: true } })] });
  await sw.push({ chatId: 'c1', kind: 'finished' });
  assert.equal(sw.shown[0].silent, false);
});

test('a new service worker takes over at once, and claims no page', () => {
  sw.listeners.install({ waitUntil() {} });
  assert.equal(sw.skippedWaiting, 1);
  assert.equal(sw.listeners.activate, undefined);
});

test('a page in front on another server\'s host still counts: the chat id alone tells', async () => {
  sw = loadServiceWorker({ windows: [windowClient({ reply: { chatId: 'c1', visible: true } })] });
  await sw.push({ chatId: 'c1', kind: 'finished', host: '[::1]:7777' });
  assert.equal(sw.shown[0].silent, true);
});

test('a page that doesn\'t answer, answers it\'s not in front, or is hidden doesn\'t silence it', async () => {
  const hidden = windowClient({ reply: { chatId: 'c1', visible: true }, visibilityState: 'hidden' });
  sw = loadServiceWorker({ windows: [
    windowClient({ reply: undefined }),
    windowClient({ reply: { chatId: 'c1', visible: false } }),
    hidden,
  ] });
  await sw.push({ chatId: 'c1', kind: 'approval' });
  assert.equal(sw.shown[0].silent, false);
  assert.deepEqual(hidden.messages, [], 'a hidden page is not asked');
});

test('the open pages are asked all at once', async () => {
  const answers = [];
  const answer = (send) => answers.push(send);
  const first = windowClient({ reply: { chatId: 'c9', visible: true }, answer });
  const second = windowClient({ reply: { chatId: 'c1', visible: true }, answer });
  sw = loadServiceWorker({ windows: [first, second] });
  const pushed = sw.push({ chatId: 'c1', kind: 'finished' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(first.messages.length + second.messages.length, 2, 'the second asked before the first answered');
  answers.forEach((send) => send());
  await pushed;
  assert.equal(sw.shown[0].silent, true);
});

test('a push without data, or with data that isn\'t JSON, still notifies', async () => {
  await sw.pushWithoutData();
  await sw.push(() => null);
  await sw.push(() => { throw new SyntaxError('Unexpected token'); });
  assert.deepEqual(sw.shown.map(({ title, body }) => [title, body]), [['ECA', 'A chat needs you'], ['ECA', 'A chat needs you'], ['ECA', 'A chat needs you']]);
});

test('clicking a notification brings the focused ECA tab back on its chat, of its connection', async () => {
  const background = windowClient({ focused: false });
  const front = windowClient({ focused: true });
  sw = loadServiceWorker({ windows: [background, front] });
  await sw.push({ chatId: 'c1', kind: 'approval', host: 'exp.example:7779' });
  const opening = (client) => plain(client.messages).filter((m) => m.type === 'eca-push:open-chat');
  await sw.click(sw.shown[0].data);
  assert.deepEqual(opening(front), [{ type: 'eca-push:open-chat', chatId: 'c1', connection: 'conn-a', host: 'exp.example:7779' }]);
  assert.equal(front.focusCalls, 1);
  assert.deepEqual(opening(background), []);
  assert.equal(background.focusCalls, 0);
  assert.deepEqual(sw.opened, []);
});

test('clicking opens ECA on the chat when no tab is open, or none may take focus', async () => {
  sw = loadServiceWorker({ windows: [], scope: 'https://eca.example/push/conn%20b/' });
  await sw.push({ chatId: 'c1', kind: 'finished', host: 'exp.example:7779' });
  await sw.click(sw.shown[0].data);
  assert.deepEqual(sw.opened, ['/?chat=c1&connection=conn+b&server=exp.example%3A7779']);

  sw = loadServiceWorker({ windows: [windowClient({ refuseFocus: true })] });
  await sw.click({ chatId: 'c1', connection: 'conn-a' });
  assert.deepEqual(sw.opened, ['/?chat=c1&connection=conn-a']);
});
