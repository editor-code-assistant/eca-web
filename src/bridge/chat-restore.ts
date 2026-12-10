/**
 * Chat restore — converts stored server messages to webview events.
 *
 * The ECA server stores messages in LLM conversation format
 * (user/assistant/tool_call/tool_call_output/reason/flag/...).
 *
 * The webview expects fine-grained contentReceived events
 * (text, toolCallPrepare, toolCalled, reasonStarted, etc.).
 *
 * This module bridges the two formats during chat restoration, following
 * what ECA itself sends editors when they reopen a chat (`chat/open`, see
 * ECA's `eca.features.chat.replay`), so a restored chat looks as it did live.
 */

import type { ChatContentReceivedParams, TaskDetails } from '@webview/protocol';
import type {
  AskQuestionData,
  RemoteChat,
  StoredCompactMarkerContent,
  StoredFlagContent,
  StoredMessage,
  StoredReasonContent,
  StoredServerToolResultContent,
  StoredServerToolUseContent,
  StoredTextContent,
  StoredToolCallContent,
  StoredToolCallOutputContent,
} from './types';

/** A contentReceived event ready to be dispatched to the webview. */
export type RestoreEvent = ChatContentReceivedParams;

/**
 * Convert a single stored message into one or more webview events.
 *
 * Returns an empty array for roles with no webview representation
 * (e.g. generated images: the webview has no image content), so the
 * caller can safely iterate without null checks.
 */
export function storedMessageToEvents(chatId: string, msg: StoredMessage): RestoreEvent[] {
  switch (msg.role) {
    case 'user':
    case 'system':
    case 'assistant':
      return convertTextMessage(chatId, msg.role, msg);
    case 'tool_call':
      return convertToolCall(chatId, msg);
    case 'tool_call_output':
      return convertToolCallOutput(chatId, msg);
    case 'reason':
      return convertReason(chatId, msg);
    case 'server_tool_use':
      return convertServerToolUse(chatId, msg);
    case 'server_tool_result':
      return convertServerToolResult(chatId, msg);
    case 'compact_marker':
      return convertCompactMarker(chatId, msg);
    case 'flag':
      return convertFlag(chatId, msg);
    case 'image_generation_call':
      return [];
    default:
      console.log(`[chat-restore] Unknown message role: ${msg.role}`);
      return [];
  }
}

/**
 * Restore a full chat into a sequence of dispatch-ready events.
 *
 * This includes:
 * 1. All stored messages → contentReceived events (consecutive reasons
 *    merged into one reasoning block, as ECA groups them live), each
 *    message ending a turn followed by what the turn used (`turnUsage`)
 * 2. The task list as it is now → a `task` result (see `taskStateEvent`)
 * 3. Tool calls waiting on the user's approval → their approval cards
 * 4. Chat title → metadata event
 * 5. Running status → progress event (if still running)
 */
export function chatToRestoreEvents(chat: RemoteChat): RestoreEvent[] {
  const events: RestoreEvent[] = [];

  if (!chat?.id) return events;

  // Replay stored messages
  events.push(...messagesToRestoreEvents(chat.id, chat.messages ?? []));

  // The task list as it is now (the page may not hold the call reporting it)
  const task = taskStateEvent(chat);
  if (task) events.push(task);

  // Tool calls waiting on the user's approval: not stored until they run
  const approvals = pendingApprovalEvents(chat);
  events.push(...approvals);

  // Title metadata
  if (chat.title) {
    events.push({
      chatId: chat.id,
      role: 'system',
      content: { type: 'metadata', title: chat.title },
    });
  }

  // Running indicator, telling a call waits on the user as ECA does live
  if (chat.status === 'running') {
    events.push({
      chatId: chat.id,
      role: 'system',
      content: {
        type: 'progress',
        state: 'running',
        text: approvals.length ? 'Waiting for tool call approval' : 'Running...',
      },
    });
  }

  return events;
}

/**
 * The tool calls waiting on the user's approval, as ECA sends them live:
 * prepared, then run with `manualApproval`, which the webview shows as the
 * approval card. They're only in the snapshot (`pendingToolCalls`): a call
 * is stored once it ran (or was rejected), so a page reloading (a phone
 * back from the background) lost them, with no way to approve. Calls that
 * ask the user (with a requestId) are questions, see `chatToPendingQuestions`.
 *
 * The snapshot covers only this chat: a call of one of its subagents
 * waiting on approval isn't restored, until ECA tells those too.
 */
function pendingApprovalEvents(chat: RemoteChat): RestoreEvent[] {
  return (chat.pendingToolCalls ?? []).flatMap((call): RestoreEvent[] => {
    // An approved ask_user executing before it got its requestId looks the
    // same, briefly: its live question then replaces the card.
    if (!call.manualApproval || call.requestId) return [];
    const fields = {
      id: call.id,
      name: call.name,
      server: call.server,
      origin: (call.origin as 'native' | 'mcp') || 'native',
      manualApproval: true,
      summary: call.summary,
      details: call.details,
    };
    // Casts: the webview's types list `arguments` and type the details,
    // though ECA sends an argument map and details of any shape (as live).
    // The run's arguments replace the prepared text, as in ECA's replay.
    return [
      { chatId: chat.id, role: 'assistant', content: { type: 'toolCallPrepare', ...fields, argumentsText: '' } as any },
      { chatId: chat.id, role: 'assistant', content: { type: 'toolCallRun', ...fields, arguments: call.arguments ?? {} } as any },
    ];
  });
}

/**
 * Stored messages (a whole chat or one page of it) → contentReceived
 * events: consecutive reasons merged, each message ending a turn followed
 * by its `turnUsage`. No title or status: a page of older messages has none.
 *
 * A page's edge can fall between tool calls and their results. The webview
 * ignores a result for a call it doesn't have, so the calls of results
 * whose call is not in `messages` (see `splitCallIds`) are restored first,
 * from what their results stored: they came before everything here. The
 * page before then holds those calls again: `shownCallIds` (the calls
 * already restored this way) skips them.
 */
export function messagesToRestoreEvents(
  chatId: string,
  messages: StoredMessage[],
  shownCallIds?: ReadonlySet<string>,
): RestoreEvent[] {
  const events: RestoreEvent[] = [];
  const split = splitCallIds(messages);
  for (const msg of messages) {
    const call = callOf(msg);
    if (call?.result && split.has(call.id)) events.push(...callFromResult(chatId, msg));
  }
  for (const msg of mergeAdjacentReasons(messages)) {
    const call = callOf(msg);
    // A call restored with its result from the page after keeps only what its turn used.
    const shown = !!call && !call.result && !!shownCallIds?.has(call.id);
    if (!shown) events.push(...storedMessageToEvents(chatId, msg));
    // After the message, even one showing nothing, as ECA replays it.
    if (msg.turnUsage) {
      events.push({ chatId, role: 'system', content: { ...msg.turnUsage, type: 'turnUsage' } });
    }
  }
  return events;
}

/**
 * Ids of the calls whose result is in `messages` but not the call, in the
 * order of their results: a page edge split them, the call is in the page
 * before (see `messagesToRestoreEvents`).
 */
export function splitCallIds(messages: StoredMessage[]): Set<string> {
  const started = new Set<string>();
  const split = new Set<string>();
  for (const msg of messages) {
    const call = callOf(msg);
    if (!call) continue;
    if (!call.result) started.add(call.id);
    else if (!started.has(call.id)) split.add(call.id);
  }
  return split;
}

/** The tool call a stored message starts or ends (`result`), if any. */
function callOf(msg: StoredMessage): { id: string; result: boolean } | null {
  switch (msg.role) {
    case 'tool_call':
      return { id: (msg.content as StoredToolCallContent).id, result: false };
    case 'tool_call_output':
      return { id: (msg.content as StoredToolCallOutputContent).id, result: true };
    case 'server_tool_use':
      return { id: (msg.content as StoredServerToolUseContent).id, result: false };
    case 'server_tool_result':
      return { id: (msg.content as StoredServerToolResultContent).toolUseId, result: true };
    default:
      return null;
  }
}

/** The call of a result whose call is in an older page, from what the result stored. */
function callFromResult(chatId: string, msg: StoredMessage): RestoreEvent[] {
  if (msg.role === 'server_tool_result') {
    const { toolUseId: id } = msg.content as StoredServerToolResultContent;
    return convertServerToolUse(chatId, { ...msg, role: 'server_tool_use', content: { id, name: 'web_search' } });
  }
  const tco = msg.content as StoredToolCallOutputContent;
  return convertToolCall(chatId, {
    ...msg,
    role: 'tool_call',
    content: {
      id: tco.id,
      name: tco.name,
      fullName: tco.fullName,
      arguments: tco.arguments ?? {},
      origin: tco.origin,
      summary: tco.summary,
      details: tco.details,
      server: tco.server,
    },
  });
}

/**
 * The chat's task list as ECA keeps it now (`chat.task`), as the result
 * of a `task` call: the task panel shows what the last one reported, and
 * a chat opened at its newest messages may not hold it. Built as ECA's
 * task tool builds its details. None from servers that don't send it.
 */
function taskStateEvent(chat: RemoteChat): RestoreEvent | null {
  const state = chat.task;
  if (!state || !Array.isArray(state.tasks)) return null;
  const tasks = state.tasks;
  const statusOf = new Map(tasks.map((t) => [t.id, t.status]));
  const count = (status: string) => tasks.filter((t) => t.status === status).length;
  const details: TaskDetails = {
    type: 'task',
    ...(state.activeSummary ? { activeSummary: state.activeSummary } : {}),
    inProgressTaskIds: tasks.filter((t) => t.status === 'in-progress').map((t) => t.id),
    tasks: tasks.map((t) => {
      const blockedBy = [...(t.blockedBy ?? [])].sort((a, b) => a - b);
      return {
        id: t.id,
        subject: t.subject,
        description: t.description ?? '',
        status: t.status,
        priority: t.priority ?? 'medium',
        // Blocked while a task it waits on isn't done.
        isBlocked: blockedBy.some((id) => statusOf.get(id) !== 'done'),
        ...(blockedBy.length ? { blockedBy } : {}),
      };
    }),
    summary: { done: count('done'), inProgress: count('in-progress'), pending: count('pending'), total: tasks.length },
  };
  return {
    chatId: chat.id,
    role: 'assistant',
    content: {
      type: 'toolCalled',
      id: 'eca-web-task-state',
      name: 'task',
      server: 'eca',
      origin: 'native',
      error: false,
      outputs: [],
      details,
    } as any, // Details shape varies — safe cast
  };
}

/**
 * Restore actionable ask_user calls from the current snapshot, not history.
 * Dispatch these through chat/askQuestion after the chat's content is restored.
 * Older servers and calls still awaiting approval may have no requestId.
 */
export function chatToPendingQuestions(chat: RemoteChat): AskQuestionData[] {
  if (!chat?.id) return [];

  return (chat.pendingToolCalls ?? []).flatMap((call) => {
    if (call.name !== 'ask_user' || !call.requestId?.trim()) return [];
    const args = call.arguments;
    if (!args || typeof args.question !== 'string' || !args.question.trim()) return [];

    // Match ask_user's normalization: options may be strings, objects, or
    // a JSON-encoded array. Invalid options are ignored, not rendered as buttons.
    let rawOptions = args.options;
    if (typeof rawOptions === 'string') {
      try {
        rawOptions = JSON.parse(rawOptions);
      } catch {
        rawOptions = [];
      }
    }
    const options: AskQuestionData['options'] = [];
    if (Array.isArray(rawOptions)) {
      for (const option of rawOptions) {
        const value = typeof option === 'string' ? { label: option } : option;
        if (!isRecord(value) || typeof value.label !== 'string' || !value.label.trim()) continue;
        options.push({
          label: value.label,
          ...(typeof value.description === 'string' && value.description.trim()
            ? { description: value.description }
            : {}),
        });
      }
    }

    return [{
      chatId: chat.id,
      toolCallId: call.id,
      requestId: call.requestId,
      question: args.question,
      options,
      allowFreeform: args.allowFreeform === undefined ? true : Boolean(args.allowFreeform),
    }];
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Converters (one per stored message role)
// ---------------------------------------------------------------------------

/**
 * A user, system or assistant message: its texts in one event, without the
 * context modules added for the model only (never shown, live or restored).
 */
function convertTextMessage(
  chatId: string,
  role: 'user' | 'system' | 'assistant',
  msg: StoredMessage,
): RestoreEvent[] {
  const texts = normalizeContentArray(msg.content)
    .filter((item): item is StoredTextContent => isTextItem(item) && !isModuleContext(item))
    .map((item) => item.text);
  if (texts.length === 0) return [];
  return [{
    chatId,
    role,
    content: {
      type: 'text',
      text: texts.join('\n'),
      ...(msg.contentId ? { contentId: msg.contentId } : {}),
    },
  }];
}

function convertToolCall(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const tc = msg.content as StoredToolCallContent;
  return [{
    chatId,
    role: 'assistant',
    content: {
      type: 'toolCallPrepare',
      id: tc.id,
      name: tc.name || tc.fullName || 'unknown',
      argumentsText: typeof tc.arguments === 'string'
        ? tc.arguments
        : JSON.stringify(tc.arguments, null, 2),
      origin: (tc.origin as 'native' | 'mcp') || 'native',
      manualApproval: false,
      summary: tc.summary,
      details: tc.details,
      server: tc.server,
    } as any, // Details shape varies — safe cast
  }];
}

/**
 * A call that ran restores as called; one that didn't (`rejectionReason`,
 * e.g. the user rejected it) as run then rejected, with that reason.
 */
function convertToolCallOutput(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const tco = msg.content as StoredToolCallOutputContent;
  const name = tco.name || tco.fullName || 'unknown';

  if (tco.rejectionReason) {
    const call = {
      id: tco.id,
      name,
      server: tco.server,
      origin: (tco.origin as 'native' | 'mcp') || 'native',
      arguments: tco.arguments ?? {},
      summary: tco.summary,
      details: tco.details,
    };
    // Casts: the webview's types list `arguments` and have no `reason`,
    // though ECA sends an argument map and the reason (as live).
    return [
      {
        chatId,
        role: 'assistant',
        content: { type: 'toolCallRun', ...call, manualApproval: false } as any,
      },
      {
        chatId,
        role: 'assistant',
        content: { type: 'toolCallRejected', ...call, reason: camelCase(tco.rejectionReason) } as any,
      },
    ];
  }

  return [{
    chatId,
    role: 'assistant',
    content: {
      type: 'toolCalled',
      id: tco.id,
      name,
      error: tco.error ?? tco.output?.error ?? false,
      // Text outputs only: no module context (for the model only), and no
      // images, which the webview has no content for.
      outputs: (tco.output?.contents || []).filter((c) => !isModuleContext(c) && c?.type !== 'image'),
      totalTimeMs: tco.totalTimeMs,
      details: tco.details,
      summary: tco.summary,
      server: tco.server,
    } as any, // Details shape varies — safe cast
  }];
}

function convertReason(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const r = msg.content as StoredReasonContent;
  const events: RestoreEvent[] = [];

  events.push({
    chatId,
    role: 'assistant',
    content: { type: 'reasonStarted', id: r.id },
  });

  if (r.text) {
    events.push({
      chatId,
      role: 'assistant',
      content: { type: 'reasonText', id: r.id, text: r.text },
    });
  }

  events.push({
    chatId,
    role: 'assistant',
    content: { type: 'reasonFinished', id: r.id, totalTimeMs: r.totalTimeMs || 0 },
  });

  return events;
}

/**
 * A tool the LLM provider ran itself, e.g. its web search. Cast: the
 * webview's `ToolCallOrigin` type lacks the `'server'` origin ECA sends.
 */
function convertServerToolUse(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const s = msg.content as StoredServerToolUseContent;
  return [{
    chatId,
    role: 'assistant',
    content: {
      type: 'toolCallPrepare',
      id: s.id,
      name: s.name || 'web_search',
      argumentsText: '',
      origin: 'server',
      server: 'llm',
      manualApproval: false,
    } as any,
  }];
}

function convertServerToolResult(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const { toolUseId: id } = msg.content as StoredServerToolResultContent;
  const call = { id, name: 'web_search', origin: 'server', server: 'llm', arguments: {} };
  return [
    { chatId, role: 'assistant', content: { type: 'toolCallRun', ...call, manualApproval: false } as any },
    { chatId, role: 'assistant', content: { type: 'toolCallRunning', ...call } as any },
    { chatId, role: 'assistant', content: { type: 'toolCalled', ...call, error: false, outputs: [] } as any },
  ];
}

function convertCompactMarker(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const m = (msg.content ?? {}) as StoredCompactMarkerContent;
  const label = typeof m.label === 'string' ? m.label.trim() : '';
  const text = label
    ? `── ${label} ──`
    : m['auto?'] ? '── Chat auto-compacted ──' : '── Chat compacted ──';
  return [{ chatId, role: 'system', content: { type: 'text', text } }];
}

function convertFlag(chatId: string, msg: StoredMessage): RestoreEvent[] {
  const f = msg.content as StoredFlagContent;
  if (!msg.contentId) return [];
  return [{ chatId, role: 'system', content: { type: 'flag', text: f?.text ?? '', contentId: msg.contentId } }];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Collapses each run of consecutive reason messages into one, keeping the
 * first id, joining the non-blank texts with a blank line and summing the
 * times, as ECA groups reasoning live. The record of the turn a message of
 * the run ends goes with the merged one, as in ECA's replay.
 */
function mergeAdjacentReasons(messages: StoredMessage[]): StoredMessage[] {
  const merged: StoredMessage[] = [];
  let run: StoredMessage[] = [];
  const flush = () => {
    if (run.length === 1) {
      merged.push(run[0]);
    } else if (run.length > 1) {
      const contents = run.map((m) => m.content as StoredReasonContent);
      const texts = contents.map((c) => c.text).filter((t): t is string => typeof t === 'string' && t.trim() !== '');
      const times = contents.map((c) => c.totalTimeMs).filter((t): t is number => typeof t === 'number');
      const turnUsage = run.find((m) => m.turnUsage)?.turnUsage;
      merged.push({
        ...run[0],
        content: {
          id: contents[0].id,
          text: texts.length ? texts.join('\n\n') : undefined,
          totalTimeMs: times.length ? times.reduce((a, b) => a + b, 0) : undefined,
        },
        ...(turnUsage ? { turnUsage } : {}),
      });
    }
    run = [];
  };
  for (const msg of messages) {
    if (msg.role === 'reason') {
      run.push(msg);
    } else {
      flush();
      merged.push(msg);
    }
  }
  flush();
  return merged;
}

function isTextItem(item: unknown): item is StoredTextContent {
  return isRecord(item) && item.type === 'text' && typeof item.text === 'string';
}

/** Context a module added for the model only (a text with its module id). */
function isModuleContext(item: unknown): boolean {
  return isRecord(item) && item.module != null && item.type === 'text';
}

/** `user-choice-deny` → `userChoiceDeny`, as the protocol names reasons. */
function camelCase(value: string): string {
  return value.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Normalize content to always be an array (some roles store a single object). */
function normalizeContentArray(content: unknown): unknown[] {
  return Array.isArray(content) ? content : [content];
}
