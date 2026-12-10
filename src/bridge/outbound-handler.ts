/**
 * Outbound message handler — routes webview messages to REST API calls.
 *
 * The webview communicates via CustomEvents ('eca-web-send') or the
 * window.__ecaWebTransport.send() interface. This module maps each
 * outbound message type to the appropriate REST call or local action.
 *
 * Design: pure function mapping, no state. The WebBridge provides
 * the API client and dispatch function as dependencies.
 */

import type { EcaRemoteApi } from './api';
import type { AudioTranscribeData, AudioTranscribeReply, UserPromptData } from './types';

/** Callback to send a message to the webview via window.postMessage. */
export type Dispatch = (type: string, data: unknown) => void;

/** Context needed by the outbound handler to process messages. */
export interface OutboundContext {
  api: EcaRemoteApi;
  dispatch: Dispatch;
  /** Returns the current chat ID (for session-wide operations). */
  getCurrentChatId: () => string | null;
  /** Updates the current chat ID (e.g. after sending a prompt). */
  setCurrentChatId: (id: string) => void;
  /** Triggers initial state dispatch (called on webview/ready). */
  dispatchInitialState: () => Promise<void>;
  /** Lazy-load messages for a chat (fetches from server if not yet loaded). */
  loadChatMessages: (chatId: string) => Promise<boolean | 'not_found' | 'error'>;
  /** A page of older messages before `before` (webview `chat/history`). */
  loadHistoryPage: (chatId: string, before: string, limit?: number) => Promise<
    | { contents: unknown[]; meta?: unknown }
    | { error: { code: string; message: string } }
  >;
  /** Open a loaded chat again at its newest messages (webview `chat/open` with `limit`). */
  reopenChat: (chatId: string) => Promise<boolean | 'not_found' | 'error'>;
  /** Tells the user an action failed (the shell shows it). */
  reportError: (message: string) => void;
  /**
   * Whether the connected server offers voice dictation
   * (`POST /api/v1/transcribe`): older servers don't.
   */
  isDictationSupported: () => boolean;
}

/**
 * What the bridge tells the webview it can do on each `webview/ready`: the
 * webview records the microphone itself in browsers, so it shows the mic
 * once told so (and only for chats whose model's provider transcribes).
 */
export const WEBVIEW_DICTATION_CAPABILITIES = { dictation: { recorder: 'webview' } } as const;

/**
 * Handle a single outbound message from the webview.
 *
 * Each case is deliberately simple — one or two lines that call
 * the API client or dispatch a response. This makes it easy to
 * add new message types or audit the routing logic.
 */
export async function handleOutbound(
  msg: { type: string; data: any },
  ctx: OutboundContext,
): Promise<void> {
  const { type, data } = msg;
  const { api, dispatch } = ctx;

  try {
    switch (type) {
      // --- Lifecycle ---
      case 'webview/ready':
        // On every ready (the webview may remount and lose it), and only for
        // servers that can transcribe, so older ones never show a dead mic.
        if (ctx.isDictationSupported()) {
          dispatch('editor/capabilities', WEBVIEW_DICTATION_CAPABILITIES);
        }
        await ctx.dispatchInitialState();
        break;

      // --- Voice dictation ---
      case 'audio/transcribe':
        await handleTranscribe(data as AudioTranscribeData, ctx);
        break;

      // --- Chat operations ---
      case 'chat/userPrompt':
        await handleUserPrompt(data, ctx);
        break;

      case 'chat/toolCallApprove':
        await api.approveToolCall(data.chatId, data.toolCallId, data.save);
        break;

      case 'chat/toolCallReject':
        await api.rejectToolCall(data.chatId, data.toolCallId);
        break;

      case 'chat/promptStop':
        // Not running on the server: the page missed the turn's end (a
        // disconnect), so end it here, or it stays running and queues prompts.
        if (!(await api.stopPrompt(data.chatId))) {
          dispatch('chat/contentReceived', {
            chatId: data.chatId, role: 'system', content: { type: 'progress', state: 'finished' },
          });
        }
        break;

      case 'chat/promptSteer':
        await api.steerPrompt(data.chatId, data.message);
        break;

      case 'chat/promptSteerRemove':
        await api.removeSteer(data.chatId);
        break;

      case 'chat/delete':
        // Mirror eca-vscode: forward to the server to delete the chat
        // entirely. The SSE `chat:deleted` event keeps the sidebar and
        // message cache in sync.
        await api.deleteChat(data.chatId);
        break;

      case 'chat/rollback':
        await api.rollbackChat(data.chatId, data.contentId);
        break;

      case 'chat/clearChat':
        await api.clearChat(data.chatId);
        break;

      case 'chat/addFlag': {
        const text = window.prompt('Enter flag name');
        if (text) {
          await api.addFlag(data.chatId, data.contentId, text);
        }
        break;
      }

      case 'chat/removeFlag':
        await api.removeFlag(data.chatId, data.contentId);
        break;

      case 'chat/fork':
        await api.forkChat(data.chatId, data.contentId);
        break;

      case 'chat/answerQuestion':
        await api.answerQuestion(data.requestId, data.answer, data.cancelled);
        break;

      // --- Config changes (apply to the chat the webview targets, falling
      //     back to the current chat for older webview versions that don't
      //     forward chatId in the message). ---
      case 'chat/selectedModelChanged':
        await withTargetChat(ctx, data.chatId, (chatId) => api.changeModel(chatId, data.model));
        break;

      case 'chat/selectedAgentChanged':
        await withTargetChat(ctx, data.chatId, (chatId) => api.changeAgent(chatId, data.agent));
        break;

      case 'chat/selectedVariantChanged':
        await withTargetChat(ctx, data.chatId, (chatId) => api.changeVariant(chatId, data.variant));
        break;

      // --- Editor operations ---
      case 'editor/openUrl':
        window.open(data.url, '_blank');
        break;

      case 'editor/readInput': {
        const value = window.prompt(data.message);
        dispatch('editor/readInput', { requestId: data.requestId, value });
        break;
      }

      case 'editor/saveFile':
        downloadFile(data.content, data.defaultName);
        break;

      case 'editor/saveClipboardImage':
        // Not supported in web — return null so the webview doesn't hang
        dispatch('editor/saveClipboardImage', { requestId: data.requestId, path: null });
        break;

      case 'editor/toggleSidebar':
        window.dispatchEvent(new CustomEvent('eca-toggle-sidebar'));
        break;

      // --- Query operations (not available via REST — return empty) ---
      case 'chat/queryContext':
        dispatch('chat/queryContext', { chatId: data.chatId, contexts: [] });
        break;

      case 'chat/queryCommands':
        dispatch('chat/queryCommands', { chatId: data.chatId, commands: [] });
        break;

      case 'chat/queryFiles':
        dispatch('chat/queryFiles', { chatId: data.chatId, files: [] });
        break;

      // --- Chat update ---
      case 'chat/update': {
        const { chatId, ...params } = data as { chatId: string; title?: string; trust?: boolean };
        if (chatId) {
          await api.updateChat(chatId, params);
        }
        break;
      }

      // --- Trust mode ---
      case 'server/setTrust':
        await api.setTrust(data);
        break;

      // --- MCP operations ---
      case 'mcp/startServer':
        await api.mcpStartServer(data.name);
        break;

      case 'mcp/stopServer':
        await api.mcpStopServer(data.name);
        break;

      case 'mcp/connectServer':
        await api.mcpConnectServer(data.name);
        break;

      case 'mcp/logoutServer':
        await api.mcpLogoutServer(data.name);
        break;

      case 'mcp/disableServer':
        await api.mcpDisableServer(data.name);
        break;

      case 'mcp/enableServer':
        await api.mcpEnableServer(data.name);
        break;

      case 'mcp/updateServer':
        // Respond immediately to prevent webviewSendAndGet from hanging
        // (no REST endpoint for updating MCP server config in web context)
        console.log(`[outbound] MCP update not available in web`);
        if (data.requestId) {
          dispatch('editor/readInput', { requestId: data.requestId, value: null });
        }
        break;

      case 'mcp/addServer':
      case 'mcp/removeServer':
        // The remote ECA server doesn't expose REST endpoints for
        // add/remove (these mutate a config file on the host running the
        // server). Respond with an error-shaped payload so the form in
        // the React webview surfaces a clear "not supported" message
        // inline instead of spinning forever.
        if (data.requestId) {
          dispatch(type, {
            requestId: data.requestId,
            error: {
              code: 'not_supported',
              message: 'Adding/removing MCP servers is not available in the web client.',
            },
          });
        }
        break;

      // --- Long chats: the webview pages older messages itself ---
      //
      // A chat opens with its newest messages (`loadChatMessages`); as the
      // reader scrolls up the webview asks for the page before them.
      case 'chat/history': {
        if (!data?.requestId) break;
        const result = data.chatId && data.before
          ? await ctx.loadHistoryPage(data.chatId, data.before, typeof data.limit === 'number' ? data.limit : undefined)
          : { error: { code: 'invalid_params', message: 'chat/history needs chatId and before' } };
        dispatch('chat/history', { requestId: data.requestId, ...result });
        break;
      }

      // --- Chat resume picker (not available in web — respond cleanly) ---
      //
      // The remote ECA server doesn't expose REST endpoints for
      // `chat/list` (would need a JSON-RPC method that lists persisted
      // chats with summary metadata) or `chat/open` (which depends on
      // the server's notification cascade — `chat/cleared` +
      // `chat/opened` + `chat/contentReceived` — that the SSE channel
      // doesn't replay on demand). Return an error envelope on both
      // so the webview's resume picker sees `result.error` and stays
      // hidden — `listChats` thunk handles this by setting
      // `resumableChats = []`, which hides the resume-hint affordance
      // entirely. Users on the web client just don't see the picker,
      // rather than seeing a broken affordance that times out.
      //
      // A `chat/open` with a `limit` is not the picker: it opens a loaded
      // chat again at its newest messages (its history changed under the
      // loaded part, e.g. a stale page cursor), with the bridge's page
      // size, the same the webview asks for.
      case 'chat/open':
        if (data?.chatId && typeof data.limit === 'number') {
          const opened = await ctx.reopenChat(data.chatId);
          if (data.requestId) dispatch(type, { requestId: data.requestId, ...reopenReply(data.chatId, opened) });
          break;
        }
        // falls through: the resume picker
      case 'chat/list':
        if (data.requestId) {
          dispatch(type, {
            requestId: data.requestId,
            error: {
              code: 'not_supported',
              message: 'Resuming previous chats is not available in the web client.',
            },
          });
        }
        break;

      // --- Background Jobs ---
      case 'jobs/list': {
        const jobsResult = await api.jobsList();
        dispatch('jobs/list', { requestId: data.requestId, ...(jobsResult as object) });
        break;
      }

      case 'jobs/readOutput': {
        const outputResult = await api.jobsReadOutput(data.jobId);
        dispatch('jobs/readOutput', { requestId: data.requestId, ...(outputResult as object) });
        break;
      }

      case 'jobs/kill': {
        const killResult = await api.jobsKill(data.jobId);
        dispatch('jobs/kill', { requestId: data.requestId, ...(killResult as object) });
        break;
      }

      // --- Global config (not available in web — respond cleanly) ---
      //
      // These two messages are sent via webviewSendAndGet, which waits
      // on a matching requestId response for up to 30 s before timing
      // out. Returning an error-shaped payload immediately lets the
      // Settings → Global Config tab render a graceful "not available"
      // state instead of spinning on "Resolving path…".
      case 'editor/readGlobalConfig':
        dispatch('editor/readGlobalConfig', {
          requestId: data.requestId,
          contents: '',
          path: '',
          exists: false,
          error: 'Editing the global config is not available in the web client.',
        });
        break;

      case 'editor/writeGlobalConfig':
        dispatch('editor/writeGlobalConfig', {
          requestId: data.requestId,
          ok: false,
          error: 'Editing the global config is not available in the web client.',
        });
        break;

      // --- Logs tab (no local log buffer in a browser) ---
      //
      // A future enhancement could stream remote server logs over SSE
      // and feed `logs/appended`, but today we just surface an empty
      // buffer so LogsTab renders its "No logs yet" empty state
      // instead of an infinite spinner. The other two are genuinely
      // no-ops on web — there's nothing to clear and no folder to open.
      case 'logs/snapshot':
        dispatch('logs/snapshot', []);
        break;

      case 'logs/clear':
      case 'logs/openFolder':
        break;

      // --- Ignored (no web equivalent) ---
      case 'editor/openFile':
      case 'editor/openGlobalConfig':
      case 'editor/openServerLogs':
      case 'editor/refresh':
        break;

      default:
        console.log(`[outbound] Unhandled message: ${type}`);
    }
  } catch (err) {
    console.error(`[outbound] Error handling ${type}:`, err);
    const message = actionErrorMessage(type, err);
    if (message) ctx.reportError(message);
  }
}

/**
 * What to tell the user when the server answered an action with an error,
 * or null for failures without an answer (network, timeout): the reconnection
 * banner already covers those.
 */
function actionErrorMessage(type: string, err: unknown): string | null {
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (typeof e?.status !== 'number') return null;
  if (e.code === 'method_not_found') {
    return `This ECA doesn't offer ${type}: the ECA module serving it is disabled.`;
  }
  return `${type} failed: ${typeof e.message === 'string' ? e.message : `status ${e.status}`}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Handle a user prompt: creates a new chat if no chatId is provided.
 *
 * The server has full chat context — there's no need to re-fetch or
 * re-load messages before sending. Doing so would risk dispatching
 * `chat/cleared` on the visible chat (clearing all messages) if the
 * chat wasn't in `loadedChatIds` (e.g. after a reconnect re-sync).
 */
async function handleUserPrompt(data: UserPromptData, ctx: OutboundContext): Promise<void> {
  const chatId = data.chatId || crypto.randomUUID();
  ctx.setCurrentChatId(chatId);

  await ctx.api.sendPrompt(chatId, {
    message: data.prompt,
    model: data.model,
    agent: data.agent,
    variant: data.variant,
    trust: data.trust,
    contexts: data.contexts,
  });
}

/**
 * Transcribe the webview's recording and always answer it with an
 * `audio/transcribe` message carrying its requestId — the text, or an error
 * whose message the webview shows — so it never waits for nothing.
 */
async function handleTranscribe(data: AudioTranscribeData, ctx: OutboundContext): Promise<void> {
  const { requestId, chatId, model, audio, mimeType, language } = data;
  let reply: AudioTranscribeReply;
  try {
    const result = await ctx.api.transcribe({ audio, mimeType, chatId, model, language });
    reply = {
      requestId,
      text: result.text,
      provider: result.provider,
      ...(result.model ? { model: result.model } : {}),
    };
  } catch (err) {
    console.error('[outbound] Transcription failed:', err);
    reply = { requestId, error: transcribeError(err) };
  }
  ctx.dispatch('audio/transcribe', reply);
}

/** The webview's answer to a `chat/open` re-opening a chat (see `reopenChat`). */
function reopenReply(
  chatId: string,
  opened: boolean | 'not_found' | 'error',
): { found: true; chatId: string } | { found: false } | { error: { code: string; message: string } } {
  if (opened === true) return { found: true, chatId };
  if (opened === 'not_found') return { found: false };
  return { error: { code: 'fetch_error', message: 'Could not open the chat again.' } };
}

/** The error to show for a failed transcription request. */
function transcribeError(err: unknown): { code: string; message: string } {
  const e = err as { status?: unknown; code?: unknown; message?: unknown; name?: unknown } | null;
  if (e?.name === 'AbortError') {
    return { code: 'timeout', message: 'The transcription took too long. Try a shorter recording.' };
  }
  if (typeof e?.status !== 'number') {
    return { code: 'network_error', message: 'Could not reach ECA to transcribe the recording.' };
  }
  if (e.code === 'method_not_found') {
    return {
      code: 'method_not_found',
      message: "This ECA doesn't offer voice dictation: its eca/transcription module is disabled.",
    };
  }
  return {
    code: typeof e.code === 'string' ? e.code : 'transcription_failed',
    message: typeof e.message === 'string' && e.message ? e.message : `Transcription failed (status ${e.status}).`,
  };
}

/**
 * Run an action against an explicit chat ID when the webview provides one,
 * otherwise fall back to the current session-wide chat ID. Errors are
 * silently caught — these config changes (model/agent/variant) are
 * best-effort and must not break the UI.
 */
async function withTargetChat(
  ctx: OutboundContext,
  explicitChatId: string | undefined,
  action: (chatId: string) => Promise<void>,
): Promise<void> {
  const chatId = explicitChatId || ctx.getCurrentChatId();
  if (chatId) {
    await action(chatId).catch(() => {});
  }
}

/**
 * Trigger a file download in the browser.
 */
function downloadFile(content: string, defaultName?: string): void {
  const blob = new Blob([content], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = defaultName || 'export.md';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}
