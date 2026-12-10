// Run with: node --test tests/chat-restore.test.mjs
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
let vite;
let restore;
let WebBridge;
let messageCache;
let chatSlice;
let messages;
let state;
let originalWindow;
let originalLocalStorage;

before(async () => {
  // Use the project's existing TS transformation; no test-only build or listener.
  vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  restore = await vite.ssrLoadModule('/src/bridge/chat-restore.ts');
  ({ WebBridge } = await vite.ssrLoadModule('/src/bridge/transport.ts'));
  ({ messageCache } = await vite.ssrLoadModule('/src/bridge/message-cache.ts'));
  ({ chatSlice } = await vite.ssrLoadModule('/eca-webview/src/redux/slices/chat.ts'));
});

after(async () => { await vite?.close(); });

beforeEach(() => {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  // Node's own localStorage has no storage file here, and its methods throw.
  const stored = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => (stored.has(key) ? stored.get(key) : null),
      setItem: (key, value) => { stored.set(key, String(value)); },
      removeItem: (key) => { stored.delete(key); },
    },
  });
  messages = [];
  state = chatSlice.getInitialState();
  messageCache.clear();
  const actions = {
    'chat/batchContentReceived': 'batchContentReceived',
    'chat/contentReceived': 'addContentReceived',
    'chat/askQuestion': 'setPendingQuestion',
    'chat/cleared': 'cleared',
    'chat/deleted': 'resetChat',
    'chat/opened': 'chatOpened',
    'chat/selectChat': 'selectChat',
  };
  globalThis.window = {
    // Apply the real reducers synchronously; this is not a browser event loop.
    postMessage(message) {
      messages.push(message);
      const action = actions[message.type];
      if (action) state = chatSlice.reducer(state, chatSlice.actions[action](message.data));
    },
  };
});

afterEach(() => {
  messageCache.clear();
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else delete globalThis.window;
  if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
  else delete globalThis.localStorage;
});

const host = 'synthetic.example:1234';

function pending(overrides = {}) {
  return {
    id: 'tool-1', name: 'ask_user', requestId: 'request-1',
    arguments: {
      question: 'Which option?',
      options: [{ label: 'First', description: 'First choice' }, { label: 'Second' }],
      allowFreeform: false,
    },
    ...overrides,
  };
}

function snapshot(overrides = {}) {
  return {
    id: 'chat-1', title: 'Synthetic chat', status: 'running', messages: [],
    pendingToolCalls: [pending()],
    ...overrides,
  };
}

function event(name, data) {
  return { event: name, data: JSON.stringify(data) };
}

function bridgeFor(chat) {
  const bridge = new WebBridge(host, 'synthetic-test-token', 'http');
  bridge.api.getChat = async () => chat;
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: chat.id }] }));
  return bridge;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('pending questions retain the original identity, options and freeform permission', () => {
  assert.deepEqual(restore.chatToPendingQuestions(snapshot()), [{
    chatId: 'chat-1', toolCallId: 'tool-1', requestId: 'request-1',
    question: 'Which option?',
    options: [{ label: 'First', description: 'First choice' }, { label: 'Second' }],
    allowFreeform: false,
  }]);
});

test('restoration matches ask_user option normalization and defaults freeform to true', () => {
  const [question] = restore.chatToPendingQuestions(snapshot({
    pendingToolCalls: [pending({ arguments: {
      question: 'Choose or type',
      options: JSON.stringify(['One', '', null, 3, {}, { label: 'Two', description: 'Details' }]),
    } })],
  }));
  assert.deepEqual(question.options, [{ label: 'One' }, { label: 'Two', description: 'Details' }]);
  assert.equal(question.allowFreeform, true);
  const [freeformOnly] = restore.chatToPendingQuestions(snapshot({
    pendingToolCalls: [pending({ arguments: { question: 'Type an answer' } })],
  }));
  assert.deepEqual(freeformOnly.options, []);
  const [malformedOptions] = restore.chatToPendingQuestions(snapshot({
    pendingToolCalls: [pending({ arguments: { question: 'Still answerable', options: '{invalid' } })],
  }));
  assert.deepEqual(malformedOptions.options, []);
});

test('history, approvals and incomplete pending calls do not invent interactive questions', () => {
  const chat = snapshot({
    messages: [{ role: 'tool_call', content: { id: 'old', name: 'ask_user', arguments: { question: 'Old?' } } }],
    pendingToolCalls: [
      { id: 'approval', name: 'shell_command', arguments: { command: 'pwd' }, manualApproval: true },
      pending({ requestId: undefined }),
      pending({ requestId: '' }),
      pending({ arguments: { question: '  ' } }),
      pending({ arguments: null }),
    ],
  });
  assert.deepEqual(restore.chatToPendingQuestions(chat), []);
  assert.deepEqual(restore.chatToPendingQuestions({ id: 'older-server' }), []);
  assert.equal(restore.chatToRestoreEvents(chat)[0].content.type, 'toolCallPrepare');
});

test('late opening creates the chat before restoring its answerable question', async () => {
  const bridge = bridgeFor(snapshot());
  await bridge.dispatchInitialState();
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'request-1');
  assert.equal(state.chats['chat-1'].pendingQuestion.options.length, 2);
  assert.ok(messages.findIndex(m => m.type === 'chat/batchContentReceived')
    < messages.findIndex(m => m.type === 'chat/askQuestion'));
  let submission;
  bridge.api.answerQuestion = async (...args) => { submission = args; };
  bridge.routeOutbound({
    type: 'chat/answerQuestion',
    data: { requestId: state.chats['chat-1'].pendingQuestion.requestId, answer: 'First', cancelled: false },
  });
  assert.deepEqual(submission, ['request-1', 'First', false]);
});

test('a new connection cannot hide a question behind cached pre-question history', async () => {
  messageCache.set(host, 'chat-1', snapshot({ pendingToolCalls: [] }));
  const bridge = bridgeFor(snapshot());
  let fetches = 0;
  bridge.api.getChat = async () => { fetches++; return snapshot(); };
  await bridge.dispatchInitialState();
  assert.equal(fetches, 1);
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'request-1');
});

test('reconnect refreshes pending state even when history was already loaded and cached', async () => {
  const bridge = bridgeFor(snapshot({ pendingToolCalls: [] }));
  await bridge.dispatchInitialState();
  assert.equal(state.chats['chat-1'].pendingQuestion, undefined);
  bridge.api.getChat = async () => snapshot();
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }] }));
  await bridge.syncAfterReconnect();
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'request-1');
});

test('cached questions absent from a fresh connection snapshot are not resurrected', async () => {
  messageCache.set(host, 'chat-1', snapshot());
  const bridge = bridgeFor(snapshot({ status: 'idle', pendingToolCalls: [] }));
  await bridge.dispatchInitialState();
  assert.equal(state.chats['chat-1'].pendingQuestion, undefined);
  assert.equal(messages.some(m => m.type === 'chat/askQuestion'), false);
});

test('questions predating webview readiness are recovered from the fresh snapshot', async () => {
  const bridge = bridgeFor(snapshot());
  bridge.handleSSEEvent(event('chat:ask-question', restore.chatToPendingQuestions(snapshot())[0]));
  // RootWrapper resets chats before sending webview/ready.
  state = chatSlice.reducer(state, chatSlice.actions.resetChats());
  await bridge.dispatchInitialState();
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'request-1');
});

test('pre-ready text already in the snapshot is not appended twice', async () => {
  const chat = snapshot({
    status: 'idle', pendingToolCalls: [],
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Hello' }] }],
  });
  const bridge = bridgeFor(chat);
  bridge.handleSSEEvent(event('chat:content-received', {
    chatId: chat.id, role: 'assistant', content: { type: 'text', text: 'Hello' },
  }));
  state = chatSlice.reducer(state, chatSlice.actions.resetChats());
  await bridge.dispatchInitialState();
  assert.equal(state.chats[chat.id].messages
    .filter(message => message.type === 'text' && message.role === 'assistant')
    .map(message => message.value).join(''), 'Hello');
});

test('question events during initial restoration follow chat creation', async () => {
  const bridge = bridgeFor(snapshot({ pendingToolCalls: [] }));
  const response = deferred();
  bridge.api.getChat = () => response.promise;
  const loading = bridge.dispatchInitialState();
  bridge.handleSSEEvent(event('chat:ask-question', {
    chatId: 'chat-1', requestId: 'during-restore', question: 'Live?', options: [],
  }));
  assert.equal(messages.some(m => m.type === 'chat/askQuestion'), false);
  response.resolve(snapshot({ pendingToolCalls: [] }));
  await loading;
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'during-restore');
});

test('snapshot and live delivery of the same request retain one pending question', async () => {
  const chat = snapshot();
  const [question] = restore.chatToPendingQuestions(chat);
  const bridge = bridgeFor(chat);
  const response = deferred();
  bridge.api.getChat = () => response.promise;
  const loading = bridge.dispatchInitialState();
  bridge.handleSSEEvent(event('chat:ask-question', question));
  response.resolve(chat);
  await loading;
  assert.deepEqual(state.chats[chat.id].pendingQuestion, question);
});

test('question events during lazy chat loading are not dropped by the reducer', async () => {
  const bridge = bridgeFor(snapshot({ pendingToolCalls: [] }));
  await bridge.dispatchInitialState();
  const response = deferred();
  bridge.api.getChat = () => response.promise;
  const loading = bridge.loadChatMessages('chat-2');
  bridge.handleSSEEvent(event('chat:ask-question', {
    chatId: 'chat-2', requestId: 'during-load', question: 'Live?', options: [],
  }));
  response.resolve(snapshot({ id: 'chat-2', pendingToolCalls: [] }));
  await loading;
  assert.equal(state.chats['chat-2'].pendingQuestion?.requestId, 'during-load');
});

test('the already-connected live question path still works', async () => {
  const bridge = bridgeFor(snapshot({ pendingToolCalls: [] }));
  await bridge.dispatchInitialState();
  bridge.handleSSEEvent(event('chat:ask-question', {
    chatId: 'chat-1', requestId: 'live', question: 'Live?', options: [{ label: 'Yes' }],
  }));
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'live');
  assert.equal(messageCache.has(host, 'chat-1'), false);
});

test('a matching tool completion clears a question answered by another client', async () => {
  const bridge = bridgeFor(snapshot({ pendingToolCalls: [] }));
  await bridge.dispatchInitialState();
  bridge.handleSSEEvent(event('chat:ask-question', {
    chatId: 'chat-1', toolCallId: 'tool-1', requestId: 'live', question: 'Live?', options: [],
  }));
  bridge.handleSSEEvent(event('chat:content-received', {
    chatId: 'chat-1', role: 'system',
    content: {
      type: 'toolCalled', origin: 'native', id: 'other-tool', name: 'read_file',
      arguments: [], error: false, outputs: [], totalTimeMs: 1,
    },
  }));
  assert.equal(state.chats['chat-1'].pendingQuestion.requestId, 'live');
  bridge.handleSSEEvent(event('chat:content-received', {
    chatId: 'chat-1', role: 'system',
    content: {
      type: 'toolCalled', origin: 'native', id: 'tool-1', name: 'ask_user',
      arguments: [], error: false, outputs: [], totalTimeMs: 1,
    },
  }));
  assert.equal(state.chats['chat-1'].pendingQuestion, undefined);
});

test('a disconnected bridge does not publish a delayed snapshot into another session', async () => {
  const bridge = bridgeFor(snapshot());
  const response = deferred();
  bridge.api.getChat = () => response.promise;
  const loading = bridge.dispatchInitialState();
  bridge.disconnect();
  const count = messages.length;
  response.resolve(snapshot());
  await loading;
  assert.equal(messages.length, count);
});

const idle = (overrides = {}) => snapshot({ status: 'idle', pendingToolCalls: [], title: undefined, ...overrides });
const contents = (chat) => restore.chatToRestoreEvents(chat).map(e => e.content);

test('a rejected call restores rejected, with its summary and reason', async () => {
  const call = {
    id: 'tc-1', name: 'shell_command', fullName: 'eca__shell_command', server: 'eca', origin: 'native',
    arguments: { command: 'echo hi' }, summary: '$ echo hi',
  };
  const chat = idle({ messages: [
    { role: 'tool_call', content: call },
    { role: 'tool_call_output', content: {
      ...call, rejectionReason: 'user-choice-deny',
      output: { error: true, contents: [{ type: 'text', text: 'This tool call did NOT run' }] },
    } },
  ] });
  const events = contents(chat);
  assert.deepEqual(events.map(c => c.type), ['toolCallPrepare', 'toolCallRun', 'toolCallRejected']);
  assert.equal(events[2].reason, 'userChoiceDeny');
  await bridgeFor(chat).dispatchInitialState();
  const tool = state.chats['chat-1'].messages.find(m => m.type === 'toolCall');
  assert.equal(tool.status, 'rejected');
  assert.equal(tool.summary, '$ echo hi');
});

const waiting = (overrides = {}) => ({
  id: 'tc-wait', name: 'shell_command', server: 'eca', origin: 'native',
  arguments: { command: 'echo hi' }, summary: '$ echo hi', manualApproval: true,
  ...overrides,
});
const awaitingApproval = (overrides = {}) => idle({
  status: 'running', title: 'Synthetic chat',
  messages: [{ role: 'user', contentId: 'c-1', content: [{ type: 'text', text: 'Run it' }] }],
  pendingToolCalls: [waiting()],
  ...overrides,
});
const toolCalls = (chatId = 'chat-1') => state.chats[chatId].messages.filter((m) => m.type === 'toolCall');

/** A bridge over several chats, the last one restored first unless the user views another. */
function bridgeForChats(...chats) {
  const bridge = new WebBridge(host, 'synthetic-test-token', 'http');
  const byId = new Map(chats.map((c) => [c.id, c]));
  bridge.api.getChat = async (id) => byId.get(id);
  bridge.handleSessionConnected(event('session:connected', { chats: chats.map((c) => ({ id: c.id })) }));
  return { bridge, byId };
}

test('a reopened chat shows the approval card of a call waiting on the user', async () => {
  const bridge = bridgeFor(awaitingApproval());
  await bridge.dispatchInitialState();
  const [tool] = toolCalls();
  assert.equal(tool.id, 'tc-wait');
  assert.equal(tool.status, 'run');
  assert.equal(tool.manualApproval, true);
  assert.equal(tool.summary, '$ echo hi');
  assert.deepEqual(JSON.parse(tool.argumentsText), { command: 'echo hi' });
});

test('a waiting call restores after the stored messages and before the title and progress', () => {
  const events = contents(awaitingApproval());
  assert.deepEqual(events.map((c) => c.type), ['text', 'toolCallPrepare', 'toolCallRun', 'metadata', 'progress']);
  assert.equal(events[1].argumentsText, '', 'the run\'s arguments replace it, as in ECA\'s replay');
  assert.equal(events[4].text, 'Waiting for tool call approval', 'as ECA tells it live');
  assert.equal(contents(awaitingApproval({ pendingToolCalls: [] })).at(-1).text, 'Running...');
});

test('approving from a restored card reaches the server', async () => {
  const bridge = bridgeFor(awaitingApproval());
  await bridge.dispatchInitialState();
  let approved;
  bridge.api.approveToolCall = async (...args) => { approved = args; };
  bridge.routeOutbound({
    type: 'chat/toolCallApprove', data: { chatId: 'chat-1', toolCallId: toolCalls()[0].id, save: 'session' },
  });
  assert.deepEqual(approved, ['chat-1', 'tc-wait', 'session']);
});

test('an ask_user waiting on approval gets its card, and one answering gets its question instead', () => {
  const asking = waiting({ id: 'ask', name: 'ask_user', arguments: { question: 'Which?' } });
  assert.deepEqual(contents(awaitingApproval({ pendingToolCalls: [asking] }))
    .filter((c) => c.type === 'toolCallRun').map((c) => c.id), ['ask']);
  assert.deepEqual(contents(awaitingApproval({ pendingToolCalls: [{ ...asking, requestId: 'request-1' }] }))
    .filter((c) => c.type === 'toolCallRun'), []);
});

test('questions, calls not waiting on approval and older servers get no approval card', () => {
  const chat = awaitingApproval({
    pendingToolCalls: [
      pending({ manualApproval: true }),
      waiting({ id: 'auto', manualApproval: false }),
      // An older server doesn't tell whether a call waits on approval.
      waiting({ id: 'older', manualApproval: undefined }),
    ],
  });
  assert.deepEqual(contents(chat).filter((c) => c.type === 'toolCallRun'), []);
});

test('a reconnect keeps one approval card for a call still waiting', async () => {
  const bridge = bridgeFor(awaitingApproval());
  await bridge.dispatchInitialState();
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }] }));
  await bridge.syncAfterReconnect();
  assert.equal(toolCalls().length, 1);
  assert.equal(toolCalls()[0].status, 'run');
});

test('a turn that ended while disconnected no longer shows running after a reconnect', async () => {
  const chat = idle({ messages: [{ role: 'user', contentId: 'c-1', content: [{ type: 'text', text: 'Run it' }] }] });
  const bridge = bridgeFor({ ...chat, status: 'running' });
  await bridge.dispatchInitialState();
  assert.equal(state.chats['chat-1'].progress, 'Running...');
  // Its idle event was lost with the connection; the snapshot tells it.
  bridge.api.getChat = async () => chat;
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }] }));
  await bridge.syncAfterReconnect();
  assert.equal(state.chats['chat-1'].progress, undefined);
});

test('stopping a chat the server no longer runs ends the turn the page still shows', async () => {
  const bridge = bridgeFor(snapshot({ pendingToolCalls: [] }));
  await bridge.dispatchInitialState();
  assert.equal(state.chats['chat-1'].progress, 'Running...');
  const answer = (status) => async () => {
    if (status === 200) return undefined;
    throw Object.assign(new Error(`failed: ${status}`), { status });
  };
  const stop = async () => {
    bridge.routeOutbound({ type: 'chat/promptStop', data: { chatId: 'chat-1' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  bridge.api.request = answer(200);
  await stop();
  assert.equal(state.chats['chat-1'].progress, 'Running...', 'a stopped run ends with its own events');
  bridge.api.request = answer(409);
  await stop();
  assert.equal(state.chats['chat-1'].progress, undefined);
  bridge.api.request = answer(500);
  await assert.rejects(bridge.api.stopPrompt('chat-1'));
});

test('a reconnect reloads the chat the user is viewing, which stays selected', async () => {
  const { bridge, byId } = bridgeForChats(idle(), idle({ id: 'chat-2' }));
  await bridge.dispatchInitialState();
  await bridge.selectChat('chat-1');
  // Back from the background: a call of the viewed chat now waits on the user.
  byId.set('chat-1', awaitingApproval());
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }, { id: 'chat-2' }] }));
  await bridge.syncAfterReconnect();
  assert.equal(toolCalls().length, 1);
  assert.equal(toolCalls()[0].status, 'run');
  assert.equal(bridge.getSelectedChatId(), 'chat-1');
  assert.equal(state.selectedChat, 'chat-1');
});

test('a retried restore loads the chat the user is viewing', async () => {
  const { bridge, byId } = bridgeForChats(idle(), idle({ id: 'chat-2' }));
  await bridge.dispatchInitialState();
  await bridge.selectChat('chat-1');
  byId.set('chat-1', awaitingApproval());
  messageCache.clear();
  await bridge.retryRestoreChats();
  assert.equal(toolCalls().length, 1);
  assert.equal(bridge.getSelectedChatId(), 'chat-1');
});

test('a reconnect keeps the chat the user is viewing selected when it fails to load, and retries it', async () => {
  const { bridge } = bridgeForChats(idle(), idle({ id: 'chat-2' }));
  await bridge.dispatchInitialState();
  await bridge.selectChat('chat-1');
  const fetched = [];
  bridge.api.getChat = async (id) => { fetched.push(id); throw Object.assign(new Error('Bad gateway'), { status: 502 }); };
  let retries = 0;
  bridge.scheduleRestoreRetry = () => { retries++; };
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }, { id: 'chat-2' }] }));
  await bridge.syncAfterReconnect();
  assert.deepEqual([...new Set(fetched)], ['chat-1'], 'not another chat instead');
  assert.equal(retries, 1);
  assert.equal(bridge.getSelectedChatId(), 'chat-1');
});

test('the previous session\'s chat is forgotten only when it can\'t load, and tried once', async () => {
  const gone = async (id) => { throw Object.assign(new Error(`Chat ${id} does not exist`), { status: 404 }); };
  const withChats = (lastChatId, getChat) => {
    const bridge = new WebBridge(host, 'synthetic-test-token', 'http', lastChatId);
    const fetched = [];
    bridge.api.getChat = async (id) => { fetched.push(id); return getChat(id); };
    const connect = () => bridge.handleSessionConnected(
      event('session:connected', { chats: [{ id: 'chat-1' }, { id: 'chat-2' }, { id: 'chat-3' }] }));
    connect();
    const reconnect = () => { connect(); return bridge.syncAfterReconnect(); };
    return { bridge, fetched, reconnect };
  };
  // The user views another chat: the previous session's is kept.
  const viewing = withChats('chat-1', async (id) => idle({ id }));
  await viewing.bridge.dispatchInitialState();
  await viewing.bridge.selectChat('chat-2');
  await viewing.reconnect();
  assert.equal(viewing.bridge.preferredChatId, 'chat-1');
  assert.equal(viewing.bridge.getSelectedChatId(), 'chat-2');
  // It's gone: forgotten, the most recent chat loads instead.
  const fellBack = withChats('chat-1', (id) => (id === 'chat-1' ? gone(id) : idle({ id })));
  await fellBack.bridge.dispatchInitialState();
  assert.equal(fellBack.bridge.preferredChatId, null);
  assert.equal(fellBack.bridge.getSelectedChatId(), 'chat-3');
  // Viewed and preferred both: tried once.
  const both = withChats('chat-1', async (id) => idle({ id }));
  await both.bridge.dispatchInitialState();
  both.fetched.length = 0;
  both.bridge.api.getChat = async (id) => { both.fetched.push(id); return id === 'chat-1' ? gone(id) : idle({ id }); };
  await both.reconnect();
  assert.deepEqual(both.fetched, ['chat-1', 'chat-3']);
});

test('a call prepared before the page restored and run during it keeps its card', async () => {
  // The snapshot read before the call waited, then after: a card either way.
  for (const pendingToolCalls of [[], [waiting()]]) {
    state = chatSlice.getInitialState();
    const bridge = bridgeFor(awaitingApproval());
    const live = (content) => bridge.handleSSEEvent(event('chat:content-received', { chatId: 'chat-1', role: 'assistant', content }));
    const { arguments: args, ...call } = waiting();
    live({ type: 'toolCallPrepare', ...call, manualApproval: false, argumentsText: '{"command"' });
    // RootWrapper resets chats before sending webview/ready.
    state = chatSlice.reducer(state, chatSlice.actions.resetChats());
    const response = deferred();
    bridge.api.getChat = () => response.promise;
    const loading = bridge.dispatchInitialState();
    live({ type: 'toolCallRun', ...call, arguments: args });
    response.resolve(awaitingApproval({ pendingToolCalls }));
    await loading;
    assert.equal(toolCalls().length, 1, `${pendingToolCalls.length} pending in the snapshot`);
    assert.equal(toolCalls()[0].status, 'run');
    assert.equal(toolCalls()[0].manualApproval, true);
    assert.deepEqual(JSON.parse(toolCalls()[0].argumentsText), { command: 'echo hi' });
  }
});

test('a call prepared before its chat opened and run during it keeps its card', async () => {
  const { response, opening, live } = await openingChat2();
  // Its prepare reached the webview, then the opening's snapshot wiped it.
  const { arguments: args, ...call } = waiting();
  live({ type: 'toolCallRun', ...call, arguments: args });
  response.resolve(idle({ id: 'chat-2', status: 'running' }));
  await opening;
  assert.equal(toolCalls('chat-2').length, 1);
  assert.equal(toolCalls('chat-2')[0].status, 'run');
});

/** Opens chat-2 with its snapshot held back, chat-1 already shown. */
async function openingChat2() {
  const bridge = bridgeFor(idle());
  await bridge.dispatchInitialState();
  // In the sidebar, as another client opened it.
  bridge.handleSSEEvent(event('chat:opened', { chatId: 'chat-2', title: 'Synthetic chat (2)' }));
  const response = deferred();
  bridge.api.getChat = () => response.promise;
  const opening = bridge.selectChat('chat-2');
  const live = (content, chatId = 'chat-2') =>
    bridge.handleSSEEvent(event('chat:content-received', { chatId, role: 'assistant', content }));
  return { bridge, response, opening, live };
}

test('a call that waits on the user while its chat is opening keeps its card', async () => {
  const { response, opening, live } = await openingChat2();
  const { arguments: args, ...call } = waiting();
  live({ type: 'toolCallPrepare', ...call, argumentsText: '' });
  live({ type: 'toolCallRun', ...call, arguments: args });
  // A chat already shown still gets its events live.
  live({ type: 'text', text: 'Live elsewhere' }, 'chat-1');
  assert.equal(state.chats['chat-1'].messages.at(-1).value, 'Live elsewhere');
  // The snapshot was taken before the call.
  response.resolve(idle({ id: 'chat-2', status: 'running' }));
  await opening;
  assert.equal(toolCalls('chat-2').length, 1);
  assert.equal(toolCalls('chat-2')[0].status, 'run');
});

test('a call that runs while its chat is opening is not left waiting on approval', async () => {
  const { bridge, response, opening, live } = await openingChat2();
  const { arguments: args, ...call } = waiting();
  live({ type: 'toolCallRunning', ...call, arguments: args });
  live({ type: 'toolCalled', ...call, error: false, outputs: [], totalTimeMs: 5 });
  bridge.handleSSEEvent(event('chat:status-changed', { chatId: 'chat-2', status: 'idle' }));
  // The snapshot was taken while the call still waited.
  response.resolve(awaitingApproval({ id: 'chat-2' }));
  await opening;
  assert.equal(toolCalls('chat-2').length, 1);
  assert.equal(toolCalls('chat-2')[0].status, 'succeeded');
  assert.equal(messages.filter((m) => m.type === 'chat/contentReceived' && m.data.chatId === 'chat-2').at(-1)
    .data.content.state, 'finished');
});

const said = (chatId) => state.chats[chatId].messages
  .filter((m) => m.type === 'text' && m.role === 'assistant').map((m) => m.value);
const saying = (text, id = 'chat-2') => idle({ id, messages: [{ role: 'assistant', content: [{ type: 'text', text }] }] });

test('a chat rolled back while opening shows what the server replayed, not the older snapshot', async () => {
  const { bridge, response, opening, live } = await openingChat2();
  bridge.handleSSEEvent(event('chat:cleared', { chatId: 'chat-2' }));
  live({ type: 'text', text: 'Replayed' });
  response.resolve(saying('Stale'));
  await opening;
  assert.deepEqual(said('chat-2'), ['Replayed']);
});

test('a chat deleted while opening is not selected', async () => {
  const { bridge, response, opening } = await openingChat2();
  bridge.handleSSEEvent(event('chat:deleted', { chatId: 'chat-2' }));
  response.resolve(idle({ id: 'chat-2' }));
  await opening;
  assert.equal(state.chats['chat-2'], undefined);
  assert.equal(state.selectedChat, 'chat-1');
  assert.equal(bridge.getSelectedChatId(), null);
  assert.equal(bridge.getChatEntries().some((e) => e.id === 'chat-2'), false);
});

test('subagent events of a chat being opened wait for its snapshot', async () => {
  const { bridge, response, opening } = await openingChat2();
  bridge.handleSSEEvent(event('chat:content-received', {
    chatId: 'sub-1', parentChatId: 'chat-2', role: 'assistant', content: { type: 'text', text: 'Exploring' },
  }));
  const fromSubagent = () => messages.filter((m) => m.type === 'chat/contentReceived' && m.data.chatId === 'sub-1');
  assert.equal(fromSubagent().length, 0);
  response.resolve(idle({ id: 'chat-2' }));
  await opening;
  assert.equal(fromSubagent().length, 1);
});

test('a chat opened twice at once loads once', async () => {
  const bridge = bridgeFor(idle());
  await bridge.dispatchInitialState();
  const responses = [deferred(), deferred()];
  let fetches = 0;
  bridge.api.getChat = () => responses[fetches++].promise;
  const first = bridge.loadChatMessages('chat-2');
  const second = bridge.loadChatMessages('chat-2');
  responses[0].resolve(saying('New'));
  // Were it fetched again, its older snapshot would land last.
  responses[1].resolve(saying('Old'));
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(fetches, 1);
  assert.deepEqual(said('chat-2'), ['New']);
});

test('a reconnect drops what was queued or loading on the previous connection', async () => {
  const { bridge, response, opening, live } = await openingChat2();
  live({ type: 'text', text: 'Hello' });
  // The new connection's snapshot already has it.
  bridge.api.getChat = async (id) => (id === 'chat-2' ? saying('Hello') : idle());
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }, { id: 'chat-2' }] }));
  await bridge.syncAfterReconnect();
  response.resolve(saying('Before the reconnect'));
  await opening;
  assert.deepEqual(said('chat-2'), ['Hello']);
  assert.equal(bridge.getSelectedChatId(), 'chat-2');
});

test('context a module added for the model is not shown, as live', () => {
  const [user, , called] = contents(idle({ messages: [
    { role: 'user', contentId: 'u1', content: [
      { type: 'text', text: 'hi' }, { type: 'text', text: 'notes', module: 'acme/memory' }] },
    { role: 'tool_call', content: { id: 'tc', name: 'read_file', arguments: {} } },
    { role: 'tool_call_output', content: { id: 'tc', name: 'read_file', error: false, output: { error: false, contents: [
      { type: 'text', text: 'file' }, { type: 'text', text: 'hook context', module: 'eca/hooks' }] } } },
  ] }));
  assert.deepEqual(user, { type: 'text', text: 'hi', contentId: 'u1' });
  assert.deepEqual(called.outputs, [{ type: 'text', text: 'file' }]);
});

test('flags, compaction markers and system texts restore as ECA replays them', () => {
  const events = restore.chatToRestoreEvents(idle({ messages: [
    { role: 'flag', contentId: 'f1', content: { text: 'checkpoint' } },
    { role: 'compact_marker', content: { 'auto?': true } },
    { role: 'compact_marker', content: { label: 'Memory saved' } },
    { role: 'compact_marker', content: {} },
    { role: 'system', content: [{ type: 'text', text: 'Note' }] },
  ] })).map(e => [e.role, e.content]);
  assert.deepEqual(events, [
    ['system', { type: 'flag', text: 'checkpoint', contentId: 'f1' }],
    ['system', { type: 'text', text: '── Chat auto-compacted ──' }],
    ['system', { type: 'text', text: '── Memory saved ──' }],
    ['system', { type: 'text', text: '── Chat compacted ──' }],
    ['system', { type: 'text', text: 'Note' }],
  ]);
});

test('consecutive reasons restore as one reasoning block', () => {
  const reason = (id, text, totalTimeMs) => ({ role: 'reason', content: { id, text, totalTimeMs } });
  assert.deepEqual(contents(idle({ messages: [
    reason('r1', null, 1000), reason('r2', 'Plan', 500), reason('r3', ' ', 0), reason('r4', 'Act', 250),
    { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
  ] })), [
    { type: 'reasonStarted', id: 'r1' },
    { type: 'reasonText', id: 'r1', text: 'Plan\n\nAct' },
    { type: 'reasonFinished', id: 'r1', totalTimeMs: 1750 },
    { type: 'text', text: 'Hi' },
  ]);
});

const turnUsage = { model: 'mock/m1', totalTimeMs: 9800, outputTokens: 412, outputTps: 87, inputTokens: 45200, cost: '0.03' };

test('what a turn used restores after the message ending it, as ECA replays it', () => {
  const call = { id: 'tc', name: 'read_file', arguments: {} };
  const events = restore.chatToRestoreEvents(idle({ messages: [
    { role: 'user', contentId: 'u1', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Hello' }], turnUsage },
    { role: 'user', contentId: 'u2', content: [{ type: 'text', text: 'read it' }] },
    { role: 'tool_call', content: call },
    // A turn stopped after a tool call: its record is on the call's output.
    { role: 'tool_call_output', content: { ...call, error: false, output: { error: false, contents: [] } },
      turnUsage: { outputTokens: 7, inputTokens: 900 } },
    // A message showing nothing still gets its record, as in ECA's replay.
    { role: 'image_generation_call', content: {}, turnUsage: { outputTokens: 1, inputTokens: 2 } },
    { role: 'user', contentId: 'u3', content: [{ type: 'text', text: 'and?' }] },
    // From before ECA kept what turns used: none.
    { role: 'assistant', content: [{ type: 'text', text: 'Older' }] },
  ] }));
  assert.deepEqual(events.map(e => [e.role, e.content.type]), [
    ['user', 'text'], ['assistant', 'text'], ['system', 'turnUsage'],
    ['user', 'text'], ['assistant', 'toolCallPrepare'], ['assistant', 'toolCalled'], ['system', 'turnUsage'],
    ['system', 'turnUsage'],
    ['user', 'text'], ['assistant', 'text'],
  ]);
  assert.deepEqual(events[2], { chatId: 'chat-1', role: 'system', content: { type: 'turnUsage', ...turnUsage } });
  assert.deepEqual(events[6].content, { type: 'turnUsage', outputTokens: 7, inputTokens: 900 });
});

test('reasons merged into one keep the record of the turn one of them ends', () => {
  const reason = (id, text, extra = {}) => ({ role: 'reason', content: { id, text, totalTimeMs: 100 }, ...extra });
  // A turn stopped while the model was thinking.
  assert.deepEqual(contents(idle({ messages: [reason('r1', 'Plan'), reason('r2', 'Act', { turnUsage })] })), [
    { type: 'reasonStarted', id: 'r1' },
    { type: 'reasonText', id: 'r1', text: 'Plan\n\nAct' },
    { type: 'reasonFinished', id: 'r1', totalTimeMs: 200 },
    { type: 'turnUsage', ...turnUsage },
  ]);
});

test('a reopened chat shows what its turns used under their answers, not in its subagents', async () => {
  const spawn = {
    id: 'sa', name: 'spawn_agent', server: 'eca', arguments: {},
    details: { type: 'subagent', subagentChatId: 'sub-1' },
  };
  const bridge = bridgeFor(idle({ messages: [
    { role: 'user', contentId: 'u1', content: [{ type: 'text', text: 'explore' }] },
    { role: 'tool_call', content: spawn },
    { role: 'tool_call_output', content: { ...spawn, error: false, output: { error: false, contents: [] } } },
    { role: 'assistant', content: [{ type: 'text', text: 'Explored' }], turnUsage },
  ] }));
  await bridge.dispatchInitialState();
  const shown = () => state.chats['chat-1'].messages.map(m => m.type);
  assert.deepEqual(shown(), ['text', 'toolCall', 'text', 'turnUsage']);
  assert.deepEqual(state.chats['chat-1'].messages[3], { type: 'turnUsage', ...turnUsage });
  // Its speed shows under its answer, so the subheader leaves it out.
  assert.equal(state.chats['chat-1'].turnUsageShown, true);
  const live = (data) => bridge.handleSSEEvent(event('chat:content-received', data));
  // A subagent's turn ends: nothing for it, in its call or in the chat.
  live({ chatId: 'sub-1', parentChatId: 'chat-1', role: 'system', content: { type: 'turnUsage', ...turnUsage } });
  assert.deepEqual(shown(), ['text', 'toolCall', 'text', 'turnUsage']);
  assert.deepEqual(state.chats['chat-1'].messages[1].subagentMessages, []);
  // The chat's own next turn ends live.
  live({ chatId: 'chat-1', role: 'system', content: { type: 'turnUsage', ...turnUsage, outputTokens: 1 } });
  assert.deepEqual(shown(), ['text', 'toolCall', 'text', 'turnUsage', 'turnUsage']);
  assert.equal(state.chats['chat-1'].messages[4].outputTokens, 1);
});

test('a search the provider ran restores as a web_search call', async () => {
  await bridgeFor(idle({ messages: [
    { role: 'server_tool_use', content: { id: 's1', name: 'web_search' } },
    { role: 'server_tool_result', content: { toolUseId: 's1' } },
  ] })).dispatchInitialState();
  const tool = state.chats['chat-1'].messages.find(m => m.type === 'toolCall');
  assert.equal(tool.name, 'web_search');
  assert.equal(tool.status, 'succeeded');
});

test('a restored chat shows its own model, agent and variant', async () => {
  await bridgeFor(idle({ model: 'mock/m2', agent: 'plan', variant: 'high' })).dispatchInitialState();
  const update = messages.find(m => m.type === 'config/updated' && m.data.chatId === 'chat-1');
  assert.deepEqual(update.data.chat, { selectModel: 'mock/m2', selectAgent: 'plan', selectVariant: 'high' });
  assert.ok(messages.findIndex(m => m.type === 'chat/batchContentReceived') < messages.indexOf(update),
    'after the chat exists: the reducer ignores unknown chats');
  state = chatSlice.reducer(state, chatSlice.actions.applyConfigToChat(update.data));
  assert.equal(state.chats['chat-1'].selectedModel, 'mock/m2');
  assert.equal(state.chats['chat-1'].selectedAgent, 'plan');
  assert.equal(state.chats['chat-1'].selectedVariant, 'high');
});

test('selecting a chat the webview already has from live events shows it', async () => {
  const bridge = bridgeFor(idle());
  await bridge.dispatchInitialState();
  // A fork, or another client's chat, reaches the webview as live events first.
  bridge.handleSSEEvent(event('chat:opened', { chatId: 'chat-2', title: 'Synthetic chat (2)' }));
  assert.equal(state.selectedChat, 'chat-1');
  bridge.api.getChat = async () => idle({
    id: 'chat-2', messages: [{ role: 'user', content: [{ type: 'text', text: 'Forked' }] }],
  });
  await bridge.selectChat('chat-2');
  assert.equal(state.selectedChat, 'chat-2');
  assert.equal(state.chats['chat-2'].messages.find(m => m.type === 'text').value, 'Forked');
});

test('a chat preferred once the bridge exists is the one it opens on connect', async () => {
  // A clicked notification while connecting: the bridge was built on the last chat shown.
  const bridge = new WebBridge(host, 'synthetic-test-token', 'http', 'chat-2');
  bridge.api.getChat = async (chatId) => idle({ id: chatId });
  bridge.handleSessionConnected(event('session:connected', { chats: [{ id: 'chat-1' }, { id: 'chat-2' }, { id: 'chat-3' }] }));
  bridge.setPreferredChat('chat-1');
  await bridge.dispatchInitialState();
  assert.equal(bridge.getSelectedChatId(), 'chat-1');
  assert.equal(state.selectedChat, 'chat-1');
});

test('any number of listeners hear the bridge reconnect, besides its banner, until they stop', () => {
  const bridge = new WebBridge(host, 'synthetic-test-token', 'http');
  const heard = [];
  bridge.onReconnection((rs) => heard.push(`banner:${rs.status}`));
  const stop = bridge.onReconnected(() => heard.push('push'));
  bridge.onReconnected(() => heard.push('other'));
  bridge.notifyReconnection({ status: 'reconnecting', attempt: 1 });
  bridge.notifyReconnection({ status: 'reconnected', attempt: 1 });
  stop();
  bridge.notifyReconnection({ status: 'reconnected', attempt: 1 });
  assert.deepEqual(heard, ['banner:reconnecting', 'banner:reconnected', 'push', 'other', 'banner:reconnected', 'other']);
});

test('a chat that loads after the user picked another one does not take the selection', async () => {
  const bridge = bridgeFor(idle());
  await bridge.dispatchInitialState();
  bridge.handleSSEEvent(event('chat:opened', { chatId: 'chat-2', title: 'Synthetic chat (2)' }));
  const response = deferred();
  bridge.api.getChat = () => response.promise;
  const slow = bridge.selectChat('chat-2');
  await bridge.selectChat('chat-1');
  response.resolve(idle({ id: 'chat-2' }));
  await slow;
  assert.equal(state.selectedChat, 'chat-1');
  assert.equal(bridge.getSelectedChatId(), 'chat-1');
});

test('removing a steer message reaches the server', () => {
  const bridge = bridgeFor(idle());
  let removed;
  bridge.api.removeSteer = async (chatId) => { removed = chatId; };
  bridge.routeOutbound({ type: 'chat/promptSteerRemove', data: { chatId: 'chat-1' } });
  assert.equal(removed, 'chat-1');
});

test('an action the server answers with an error tells the user why', async () => {
  const bridge = bridgeFor(idle());
  const reported = [];
  bridge.onActionErrored((message) => reported.push(message));
  const refused = (message, status, code) => async () => { throw Object.assign(new Error(message), { status, code }); };
  bridge.api.mcpStartServer = refused('Method mcp/startServer not found', 404, 'method_not_found');
  bridge.api.deleteChat = refused('Chat chat-9 does not exist', 404, 'chat_not_found');
  bridge.api.mcpStopServer = async () => { throw new Error('Failed to fetch'); };
  bridge.routeOutbound({ type: 'mcp/startServer', data: { name: 'github' } });
  bridge.routeOutbound({ type: 'chat/delete', data: { chatId: 'chat-9' } });
  bridge.routeOutbound({ type: 'mcp/stopServer', data: { name: 'github' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(reported, [
    "This ECA doesn't offer mcp/startServer: the ECA module serving it is disabled.",
    'chat/delete failed: Chat chat-9 does not exist',
  ], 'no answer from the server (network) is the reconnection banner\'s job');
});

function dictationBridge(sessionPayload) {
  const bridge = new WebBridge(host, 'synthetic-test-token', 'http');
  bridge.api.chats = async () => [];
  bridge.handleSessionConnected(event('session:connected', { chats: [], ...sessionPayload }));
  return bridge;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const ofType = (type) => messages.filter((m) => m.type === type).map((m) => m.data);

test('a server offering transcription gets the mic on every webview/ready, and its providers in the config', async () => {
  const bridge = dictationBridge({ transcription: { providers: ['openai'] } });
  bridge.routeOutbound({ type: 'webview/ready', data: undefined });
  await flush();
  bridge.routeOutbound({ type: 'webview/ready', data: undefined });
  await flush();
  assert.deepEqual(ofType('editor/capabilities'), [
    { dictation: { recorder: 'webview' } },
    { dictation: { recorder: 'webview' } },
  ]);
  assert.deepEqual(ofType('config/updated')[0].chat.transcription, { providers: ['openai'] });
});

test('an older server without transcription never gets the mic', async () => {
  const bridge = dictationBridge({});
  bridge.routeOutbound({ type: 'webview/ready', data: undefined });
  await flush();
  assert.deepEqual(ofType('editor/capabilities'), []);
  assert.equal('transcription' in ofType('config/updated')[0].chat, false);
});

test('audio/transcribe answers the webview with the text, or the error to show', async () => {
  const bridge = dictationBridge({ transcription: { providers: ['openai'] } });
  const sent = [];
  const outcomes = [
    async (body) => { sent.push(body); return { text: 'hello', provider: 'openai', model: 'openai/whisper-1' }; },
    async () => { throw Object.assign(new Error('Log into openai to transcribe audio.'), { status: 422, code: 'transcription_failed' }); },
    async () => { throw Object.assign(new Error('Method audio/transcribe not found'), { status: 404, code: 'method_not_found' }); },
    async () => { throw new Error('Failed to fetch'); },
  ];
  for (const [i, outcome] of outcomes.entries()) {
    bridge.api.transcribe = outcome;
    bridge.routeOutbound({
      type: 'audio/transcribe',
      data: { requestId: `r${i}`, chatId: 'chat-1', model: 'openai/gpt-5', audio: 'UklGRg==', mimeType: 'audio/wav' },
    });
    await flush();
  }
  assert.deepEqual(sent, [{ audio: 'UklGRg==', mimeType: 'audio/wav', chatId: 'chat-1', model: 'openai/gpt-5', language: undefined }]);
  const replies = ofType('audio/transcribe');
  assert.deepEqual(replies[0], { requestId: 'r0', text: 'hello', provider: 'openai', model: 'openai/whisper-1' });
  assert.deepEqual(replies[1], { requestId: 'r1', error: { code: 'transcription_failed', message: 'Log into openai to transcribe audio.' } });
  assert.equal(replies[2].error.code, 'method_not_found');
  assert.equal(replies[3].error.code, 'network_error');
  assert.equal(replies.length, 4);
});
