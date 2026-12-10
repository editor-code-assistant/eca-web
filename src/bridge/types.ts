/**
 * TypeScript types for the bridge layer.
 *
 * These types cover:
 * - REST API request/response shapes
 * - SSE event payloads
 * - Session state managed by WebBridge
 * - Outbound message types (webview → bridge)
 *
 * For webview-internal types (ChatContent, ToolCallDetails, etc.)
 * see `eca-webview/src/protocol.ts`.
 */

import type {
  AskQuestionData as _AskQuestionData,
  ChatContext as _ChatContext,
  ChatContentReceivedParams as _ChatContentReceivedParams,
  MCPServerUpdatedParams as _MCPServerUpdatedParams,
  WorkspaceFolder as _WorkspaceFolder,
} from '@webview/protocol';

// Re-export webview types used across the bridge layer,
// so consumers import from one place instead of reaching into @webview.
export type AskQuestionData = _AskQuestionData;
export type ChatContext = _ChatContext;
export type ChatContentReceivedParams = _ChatContentReceivedParams;
export type MCPServerUpdatedParams = _MCPServerUpdatedParams;
export type WorkspaceFolder = _WorkspaceFolder;

// ---------------------------------------------------------------------------
// REST API response types
// ---------------------------------------------------------------------------

/** GET /api/v1/health */
export interface HealthResponse {
  status: string;
  version: string;
}

/** GET /api/v1/session (partial — fields used by the bridge) */
export interface SessionResponse {
  workspaceFolders?: WorkspaceFolder[];
  models?: ModelInfo[];
  agents?: AgentInfo[];
  mcpServers?: MCPServerUpdatedParams[];
  /** Chat summaries only (no messages) — messages are lazy-loaded per chat. */
  chats?: ChatSummary[];
  welcomeMessage?: string;
  selectModel?: string;
  selectAgent?: string;
  variants?: string[];
  selectedVariant?: string | null;
  /** Only sent by servers offering `POST /api/v1/transcribe`. */
  transcription?: TranscriptionInfo;
}

export interface ModelInfo {
  id: string;
  [key: string]: unknown;
}

export interface AgentInfo {
  id: string;
  [key: string]: unknown;
}

/** GET /api/v1/chats — list summary */
export interface ChatSummary {
  id: string;
  title?: string;
  status?: 'idle' | 'running';
  /** Creation timestamp — epoch millis (number) or ISO string. */
  createdAt?: string | number;
  /** Last activity timestamp — epoch millis (number) or ISO string. */
  updatedAt?: string | number;
  /** Present when this chat belongs to a subagent. Subagent chats are excluded from the sidebar. */
  parentChatId?: string;
}

/** A tool call awaiting approval or an ask_user response in a chat snapshot. */
export interface PendingToolCall {
  id: string;
  name: string;
  requestId?: string;
  arguments?: Record<string, unknown>;
  /** Needed the user's approval; still waiting on it unless it is an executing ask_user (requestId). */
  manualApproval?: boolean;
  server?: string;
  origin?: string;
  summary?: string;
  details?: unknown;
}

/** GET /api/v1/chats/:id — full chat detail */
export interface RemoteChat {
  id: string;
  title?: string;
  status?: 'idle' | 'running';
  messages?: StoredMessage[];
  pendingToolCalls?: PendingToolCall[];
  /** The chat's own selection: its pick, else the session default. */
  model?: string;
  agent?: string;
  variant?: string | null;
  /** Only on a paged fetch (`limit`/`before`): where the page sits in the history. */
  messagesMeta?: ChatHistoryMeta;
  /** The chat's task list as ECA keeps it (its `task` tool's state). */
  task?: StoredTaskState;
}

/** A chat's task list as ECA's `task` tool keeps it (GET /api/v1/chats/:id `task`). */
export interface StoredTaskState {
  nextId?: number;
  activeSummary?: string | null;
  tasks?: Array<{
    id: number;
    subject: string;
    description?: string;
    status: 'done' | 'in-progress' | 'pending';
    priority?: string;
    blockedBy?: number[];
  }>;
}

/** GET /api/v1/chats/:id?limit= — the page's place in the whole history. */
export interface ChatHistoryMeta {
  total: number;
  returned: number;
  beforeCursor: string | null;
  afterCursor: string | null;
  compactionCursor: string | null;
}

/** POST /api/v1/chats/:id/prompt — request body */
export interface SendPromptBody {
  message: string;
  model?: string;
  agent?: string;
  variant?: string;
  trust?: boolean;
  contexts?: ChatContext[];
}

/** POST /api/v1/chats/:id/prompt — response */
export interface SendPromptResponse {
  chatId: string;
  model?: string;
}

/**
 * The providers that can transcribe audio for voice dictation, as the
 * server tells them in `config/updated`'s `chat.transcription` and in its
 * session state. A chat offers dictation when its model's provider is one.
 */
export interface TranscriptionInfo {
  providers: string[];
}

/** POST /api/v1/transcribe — request body, as `audio/transcribe` params. */
export interface TranscribeBody {
  /** The recording, base64-encoded. */
  audio: string;
  /** The recording's format, e.g. `audio/wav`. */
  mimeType: string;
  chatId?: string;
  /** The chat's selected model: its provider transcribes. */
  model?: string;
  /** ISO-639-1 code of the speech, e.g. `en`. */
  language?: string;
}

/** POST /api/v1/transcribe — response. */
export interface TranscribeResponse {
  text: string;
  provider: string;
  model?: string;
}

// ---------------------------------------------------------------------------
// Stored message types (LLM conversation format from the server)
// ---------------------------------------------------------------------------

export type StoredMessageRole =
  | 'user'
  | 'system'
  | 'assistant'
  | 'tool_call'
  | 'tool_call_output'
  | 'reason'
  | 'server_tool_use'
  | 'server_tool_result'
  | 'image_generation_call'
  | 'compact_marker'
  | 'flag';

export interface StoredMessage {
  role: StoredMessageRole;
  content: unknown;
  contentId?: string;
  /** Set on the message that ended a turn: what the turn used. */
  turnUsage?: StoredTurnUsage;
}

/**
 * What a turn used, kept by ECA on the last message of the turn, as it
 * told it live in the `turnUsage` content that ended the turn.
 */
export interface StoredTurnUsage {
  model?: string;
  totalTimeMs?: number;
  outputTokens: number;
  /** How fast the model generated during the turn, kept from ECA 0.175.1 on. */
  outputTps?: number;
  inputTokens: number;
  cost?: string;
}

export interface StoredTextContent {
  type: 'text';
  text: string;
  /** Set on context a module added for the model only: never shown. */
  module?: string;
}

export interface StoredToolCallContent {
  id: string;
  name?: string;
  fullName?: string;
  arguments?: string | Record<string, unknown>;
  origin?: string;
  summary?: string;
  details?: unknown;
  server?: string;
}

export interface StoredToolCallOutputContent {
  id: string;
  name?: string;
  fullName?: string;
  arguments?: string | Record<string, unknown>;
  origin?: string;
  error?: boolean;
  /** Set when the call didn't run, e.g. `user-choice-deny`: the decision's code. */
  rejectionReason?: string;
  output?: {
    error?: boolean;
    contents?: Array<{ type: string; text?: string; module?: string }>;
  };
  totalTimeMs?: number;
  details?: unknown;
  summary?: string;
  server?: string;
}

export interface StoredReasonContent {
  id: string;
  text?: string;
  totalTimeMs?: number;
}

export interface StoredFlagContent {
  text: string;
}

export interface StoredCompactMarkerContent {
  /** A module's checkpoint label. */
  label?: string;
  'auto?'?: boolean;
}

export interface StoredServerToolUseContent {
  id: string;
  name?: string;
}

export interface StoredServerToolResultContent {
  toolUseId: string;
}

// ---------------------------------------------------------------------------
// SSE event types
// ---------------------------------------------------------------------------

/** Discriminated union of all known SSE event types from the server. */
export type SSEEventType =
  | 'session:connected'
  | 'session:message'
  | 'session:disconnecting'
  | 'chat:content-received'
  | 'chat:cleared'
  | 'chat:deleted'
  | 'chat:status-changed'
  | 'chat:ask-question'
  | 'config:updated'
  | 'tool:server-updated'
  | 'trust:updated'
  | 'jobs:updated';

export interface SSESessionConnectedPayload {
  workspaceFolders?: WorkspaceFolder[];
  models?: ModelInfo[];
  agents?: AgentInfo[];
  mcpServers?: MCPServerUpdatedParams[];
  /** Chat summaries only (no messages) — messages are lazy-loaded per chat. */
  chats?: ChatSummary[];
  welcomeMessage?: string;
  selectModel?: string;
  selectAgent?: string;
  variants?: string[];
  selectedVariant?: string | null;
  trust?: boolean;
  /**
   * The providers that transcribe audio, as last notified. Only servers
   * offering `POST /api/v1/transcribe` send it, so its presence tells the
   * bridge it can offer voice dictation.
   */
  transcription?: TranscriptionInfo;
}

export interface SSETrustUpdatedPayload {
  trust: boolean;
}

export interface SSEChatStatusPayload {
  chatId: string;
  status: 'idle' | 'running';
}

export interface SSESessionMessagePayload {
  type: 'info' | 'warn' | 'error';
  message: string;
}

// ---------------------------------------------------------------------------
// Session state (held by WebBridge after connection)
// ---------------------------------------------------------------------------

export interface SessionState {
  workspaceFolders?: WorkspaceFolder[];
  models?: ModelInfo[];
  agents?: AgentInfo[];
  mcpServers?: MCPServerUpdatedParams[];
  /** Chat summaries (no messages) from the initial session:connected event. */
  chats?: ChatSummary[];
  config?: SessionConfig;
  trust?: boolean;
  /** Whether the server offers `POST /api/v1/transcribe` (voice dictation). */
  dictationSupported?: boolean;
}

export interface SessionConfig {
  chat: {
    models: string[];
    agents: string[];
    welcomeMessage: string;
    selectModel?: string;
    selectAgent?: string;
    variants: string[];
    selectedVariant: string | null;
    /** The providers that transcribe audio, when the server tells them. */
    transcription?: TranscriptionInfo;
  };
}

// ---------------------------------------------------------------------------
// Outbound messages (webview → bridge → REST)
// ---------------------------------------------------------------------------

/**
 * Union of all outbound message types the webview can send.
 * Used by handleOutbound() for type-safe routing.
 */
export type OutboundMessage =
  | { type: 'webview/ready'; data: undefined }
  | { type: 'chat/userPrompt'; data: UserPromptData }
  | { type: 'chat/toolCallApprove'; data: { chatId: string; toolCallId: string; save?: string } }
  | { type: 'chat/toolCallReject'; data: { chatId: string; toolCallId: string } }
  | { type: 'chat/promptStop'; data: { chatId: string } }
  | { type: 'chat/promptSteer'; data: { chatId: string; message: string } }
  | { type: 'chat/promptSteerRemove'; data: { chatId: string } }
  | { type: 'chat/delete'; data: { chatId: string } }
  | { type: 'chat/rollback'; data: { chatId: string; contentId: string } }
  | { type: 'chat/clearChat'; data: { chatId: string } }
  | { type: 'chat/addFlag'; data: { chatId: string; contentId: string } }
  | { type: 'chat/removeFlag'; data: { chatId: string; contentId: string } }
  | { type: 'chat/fork'; data: { chatId: string; contentId: string } }
  | { type: 'chat/answerQuestion'; data: { requestId: string; answer: string | null; cancelled: boolean } }
  | { type: 'chat/selectedModelChanged'; data: { model: string; chatId?: string; variant?: string } }
  | { type: 'chat/selectedAgentChanged'; data: { agent: string; chatId?: string } }
  | { type: 'chat/selectedVariantChanged'; data: { variant: string; chatId?: string } }
  | { type: 'chat/history'; data: { requestId: string; chatId: string; before: string; limit?: number } }
  | { type: 'chat/open'; data: { requestId?: string; chatId: string; limit?: number } }
  | { type: 'chat/list'; data: { requestId?: string } }
  | { type: 'editor/openUrl'; data: { url: string } }
  | { type: 'editor/openFile'; data: unknown }
  | { type: 'editor/openGlobalConfig'; data: unknown }
  | { type: 'editor/openServerLogs'; data: unknown }
  | { type: 'editor/refresh'; data: unknown }
  | { type: 'editor/readInput'; data: { requestId: string; message: string } }
  | { type: 'editor/saveFile'; data: { content: string; defaultName?: string } }
  | { type: 'editor/saveClipboardImage'; data: { requestId: string } }
  | { type: 'chat/queryContext'; data: { chatId: string; query: string } }
  | { type: 'chat/queryCommands'; data: { chatId: string; query: string } }
  | { type: 'chat/queryFiles'; data: { chatId: string; query: string } }
  | { type: 'mcp/startServer'; data: { name: string } }
  | { type: 'mcp/stopServer'; data: { name: string } }
  | { type: 'mcp/connectServer'; data: { name: string } }
  | { type: 'mcp/logoutServer'; data: { name: string } }
  | { type: 'mcp/updateServer'; data: { requestId?: string } }
  | { type: 'mcp/addServer'; data: { requestId?: string; name: string; [k: string]: unknown } }
  | { type: 'mcp/removeServer'; data: { requestId?: string; name: string } }
  | { type: 'server/setTrust'; data: boolean }
  | { type: 'jobs/list'; data: { requestId?: string } }
  | { type: 'jobs/readOutput'; data: { requestId?: string; jobId: string } }
  | { type: 'jobs/kill'; data: { requestId?: string; jobId: string } }
  | { type: 'audio/transcribe'; data: AudioTranscribeData };

/**
 * `audio/transcribe` from the webview: a recording to turn into text. The
 * bridge answers with a message of the same type, `AudioTranscribeReply`.
 */
export interface AudioTranscribeData {
  requestId: string;
  chatId?: string;
  model?: string;
  /** The recording, base64-encoded. */
  audio: string;
  mimeType: string;
  language?: string;
}

/** The bridge's answer to `audio/transcribe`: the text, or an error to show. */
export type AudioTranscribeReply =
  | ({ requestId: string } & TranscribeResponse)
  | { requestId: string; error: { code: string; message: string } };

export interface UserPromptData {
  chatId?: string;
  prompt: string;
  model?: string;
  agent?: string;
  variant?: string;
  trust?: boolean;
  contexts?: ChatContext[];
}

// ---------------------------------------------------------------------------
// Chat sidebar types (shell-level chat list for the sidebar)
// ---------------------------------------------------------------------------

/** Lightweight chat entry exposed to the React shell for the sidebar. */
export interface ChatEntry {
  id: string;
  title: string;
  status: 'idle' | 'running';
}

/** Callback signature for chat list change notifications. */
export type ChatListChangeCallback = (chats: ChatEntry[], selectedChatId: string | null) => void;

/** Callback signature for trust state change notifications. */
export type TrustChangeCallback = (trust: boolean) => void;

/** Callback signature for a user action the server answered with an error. */
export type ActionErrorCallback = (message: string) => void;

// ---------------------------------------------------------------------------
// Reconnection types
// ---------------------------------------------------------------------------

/** State emitted by the bridge during auto-reconnection attempts. */
export interface ReconnectionState {
  status: 'reconnecting' | 'reconnected' | 'failed';
  /** Current attempt number (1-based). */
  attempt: number;
  /** Milliseconds until the next retry (only while status === 'reconnecting'). */
  nextRetryMs?: number;
  /** Callback to manually trigger a reconnection attempt (available when status is 'reconnecting' or 'failed'). */
  retryNow?: () => void;
}

/** Callback signature for reconnection state changes. */
export type ReconnectionCallback = (state: ReconnectionState) => void;

// ---------------------------------------------------------------------------
// Webview dispatch types (bridge → webview via postMessage)
// ---------------------------------------------------------------------------

/**
 * Known dispatch message types sent to the webview via window.postMessage.
 * Matches the reducers in eca-webview/src/redux/slices/.
 */
export type DispatchType =
  | 'server/statusChanged'
  | 'server/setWorkspaceFolders'
  | 'server/setTrust'
  | 'config/updated'
  | 'tool/serversUpdated'
  | 'tool/serverRemoved'
  | 'mcp/addServer'
  | 'mcp/removeServer'
  | 'chat/contentReceived'
  | 'chat/batchContentReceived'
  | 'chat/historyMeta'
  | 'chat/history'
  | 'chat/open'
  | 'chat/list'
  | 'chat/cleared'
  | 'chat/deleted'
  | 'chat/opened'
  | 'chat/askQuestion'
  | 'chat/queryContext'
  | 'chat/queryCommands'
  | 'chat/queryFiles'
  | 'editor/readInput'
  | 'editor/saveClipboardImage'
  | 'editor/capabilities'
  | 'audio/transcribe'
  | 'jobs/updated'
  | 'jobs/list'
  | 'jobs/readOutput'
  | 'jobs/kill';
