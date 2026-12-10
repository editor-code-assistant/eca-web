/**
 * REST API client for the ECA remote server.
 *
 * Every public method corresponds to one REST endpoint.
 * All methods throw on non-OK responses (except 409 on idempotent
 * operations like stop/approve/reject where the action already happened).
 */

import type {
  ChatSummary,
  HealthResponse,
  RemoteChat,
  SendPromptBody,
  SendPromptResponse,
  SessionResponse,
  TranscribeBody,
  TranscribeResponse,
} from './types';
import type { Protocol } from './utils';
import { fetchWithTimeout, resolveBaseUrl } from './utils';

export class EcaRemoteApi {
  private baseUrl: string;
  private password: string;

  constructor(host: string, password: string, protocol?: Protocol) {
    this.baseUrl = resolveBaseUrl(host, protocol);
    this.password = password;
  }

  // ---------------------------------------------------------------------------
  // Core HTTP helpers
  // ---------------------------------------------------------------------------

  /** Build auth + optional JSON content-type headers. */
  private headers(json = false): HeadersInit {
    const h: HeadersInit = { 'Authorization': `Bearer ${this.password}` };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  /** Default timeout for REST requests (ms). */
  private static readonly REQUEST_TIMEOUT_MS = 15_000;

  /**
   * Generic fetch-check-parse helper.
   * - Adds auth headers automatically.
   * - Throws an `Error` when the response status is not OK,
   *   unless `allowStatus` includes that specific code.
   * - Returns `undefined` for 204 No Content or void endpoints.
   * - Enforces a per-request timeout via AbortController to prevent
   *   hung connections during page refresh or network instability.
   */
  private async request<T = void>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      auth?: boolean;
      /** HTTP status codes that should NOT throw (e.g. 409 for idempotent ops). */
      allowStatus?: number[];
      /** Override the default request timeout (ms). */
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const { method = 'GET', body, auth = true, allowStatus = [], timeoutMs } = options;
    const hasBody = body !== undefined;

    const url = `${this.baseUrl}${path}`;
    const res = await fetchWithTimeout(
      url,
      {
        method,
        headers: auth ? this.headers(hasBody) : (hasBody ? { 'Content-Type': 'application/json' } : undefined),
        ...(hasBody ? { body: JSON.stringify(body) } : {}),
      },
      timeoutMs ?? EcaRemoteApi.REQUEST_TIMEOUT_MS,
    );

    if (!res.ok && !allowStatus.includes(res.status)) {
      // Try to extract a structured error message from the body
      const errBody = await res.json().catch(() => null);
      const message = errBody?.error?.message || `${method} ${path} failed: ${res.status}`;
      const error = new Error(message);
      // Attach the HTTP status code so callers can distinguish 404 from
      // transient errors (500, timeout) without fragile string matching,
      // and the server's error code (e.g. `method_not_found`).
      (error as any).status = res.status;
      (error as any).code = errBody?.error?.code;
      throw error;
    }

    // Return parsed JSON for responses that have a body
    const text = await res.text();
    if (text) return JSON.parse(text) as T;
    return undefined as unknown as T;
  }

  // ---------------------------------------------------------------------------
  // Endpoints
  // ---------------------------------------------------------------------------

  /** Health check — unauthenticated, used to test reachability. */
  async health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/health', { auth: false });
  }

  /** Get the current session state (workspace, config, models, etc.). */
  async session(): Promise<SessionResponse> {
    return this.request<SessionResponse>('/session');
  }

  /** List all chat summaries. */
  async chats(): Promise<ChatSummary[]> {
    return this.request<ChatSummary[]>('/chats');
  }

  /**
   * Get a single chat. Without `page` the full message history; with it the
   * newest `limit` messages before `before` (an opaque cursor) and
   * `messagesMeta` to page older ones. A stale cursor throws with status 409.
   */
  async getChat(chatId: string, page?: { limit?: number; before?: string }): Promise<RemoteChat> {
    const query = new URLSearchParams();
    if (page?.limit !== undefined) query.set('limit', String(page.limit));
    if (page?.before) query.set('before', page.before);
    const qs = query.toString();
    return this.request<RemoteChat>(`/chats/${chatId}${qs ? `?${qs}` : ''}`);
  }

  /** Send a user prompt to a chat (creates the chat if it doesn't exist). */
  async sendPrompt(chatId: string, body: SendPromptBody): Promise<SendPromptResponse> {
    return this.request<SendPromptResponse>(`/chats/${chatId}/prompt`, {
      method: 'POST',
      body,
    });
  }

  /**
   * Stop an in-progress prompt. A 409 (not running) is no error: it answers
   * `false`, so the caller can end a turn the page still shows as running.
   */
  async stopPrompt(chatId: string): Promise<boolean> {
    try {
      await this.request(`/chats/${chatId}/stop`, { method: 'POST' });
      return true;
    } catch (err) {
      if ((err as any)?.status === 409) return false;
      throw err;
    }
  }

  /** Steer a running prompt by injecting a message at the next turn boundary. */
  async steerPrompt(chatId: string, message: string): Promise<void> {
    return this.request(`/chats/${chatId}/steer`, {
      method: 'POST',
      body: { message },
    });
  }

  /** Drop the steer message the running prompt hasn't taken yet. */
  async removeSteer(chatId: string): Promise<void> {
    return this.request(`/chats/${chatId}/steer`, { method: 'DELETE' });
  }

  /** Approve a pending tool call. Ignores 409 (already handled). */
  async approveToolCall(chatId: string, toolCallId: string, save?: string): Promise<void> {
    return this.request(`/chats/${chatId}/approve/${toolCallId}`, {
      method: 'POST',
      body: save ? { save } : undefined,
      allowStatus: [409],
    });
  }

  /** Reject a pending tool call. Ignores 409 (already handled). */
  async rejectToolCall(chatId: string, toolCallId: string): Promise<void> {
    return this.request(`/chats/${chatId}/reject/${toolCallId}`, {
      method: 'POST',
      allowStatus: [409],
    });
  }

  /** Roll back a chat to a specific content ID. */
  async rollbackChat(chatId: string, contentId: string): Promise<void> {
    return this.request(`/chats/${chatId}/rollback`, {
      method: 'POST',
      body: { contentId },
    });
  }

  /** Clear all messages in a chat. */
  async clearChat(chatId: string): Promise<void> {
    return this.request(`/chats/${chatId}/clear`, { method: 'POST' });
  }

  /** Add a flag to a chat at a specific content ID. */
  async addFlag(chatId: string, contentId: string, text: string): Promise<void> {
    return this.request(`/chats/${chatId}/flag`, {
      method: 'POST',
      body: { contentId, text },
    });
  }

  /** Remove a flag from a chat. */
  async removeFlag(chatId: string, contentId: string): Promise<void> {
    return this.request(`/chats/${chatId}/flag/${contentId}`, {
      method: 'DELETE',
    });
  }

  /** Fork a chat from a specific flag. */
  async forkChat(chatId: string, contentId: string): Promise<void> {
    return this.request(`/chats/${chatId}/fork`, {
      method: 'POST',
      body: { contentId },
    });
  }

  /** Delete a chat entirely. */
  async deleteChat(chatId: string): Promise<void> {
    return this.request(`/chats/${chatId}`, { method: 'DELETE' });
  }

  /** Change the model for a chat. */
  async changeModel(chatId: string, model: string): Promise<void> {
    return this.request(`/chats/${chatId}/model`, {
      method: 'POST',
      body: { model },
    });
  }

  /** Change the agent for a chat. */
  async changeAgent(chatId: string, agent: string): Promise<void> {
    return this.request(`/chats/${chatId}/agent`, {
      method: 'POST',
      body: { agent },
    });
  }

  /** Change the reasoning variant for a chat. */
  async changeVariant(chatId: string, variant: string): Promise<void> {
    return this.request(`/chats/${chatId}/variant`, {
      method: 'POST',
      body: { variant },
    });
  }

  /** Update chat metadata (title, trust). */
  async updateChat(chatId: string, params: { title?: string; trust?: boolean }): Promise<void> {
    return this.request(`/chats/${chatId}/update`, {
      method: 'POST',
      body: params,
    });
  }

  // ---------------------------------------------------------------------------
  // Ask Question (chat/askQuestion flow)
  // ---------------------------------------------------------------------------

  /** Answer a pending question from the server (identified by requestId). */
  async answerQuestion(requestId: string, answer: string | null, cancelled?: boolean): Promise<void> {
    return this.request('/answer', {
      method: 'POST',
      body: { requestId, answer: answer ?? null, cancelled: !!cancelled },
    });
  }

  // ---------------------------------------------------------------------------
  // Voice dictation (audio/transcribe)
  // ---------------------------------------------------------------------------

  /**
   * How long a transcription may take (ms): uploading a long recording and
   * the provider transcribing it, as long as the webview waits for it.
   */
  static readonly TRANSCRIBE_TIMEOUT_MS = 150_000;

  /**
   * Turn a recording into text with the provider of the chat's model.
   * Throws with the server's user-facing message (status 422) when it
   * can't, or `method_not_found` (404) when its transcription module is off.
   */
  async transcribe(body: TranscribeBody): Promise<TranscribeResponse> {
    return this.request<TranscribeResponse>('/transcribe', {
      method: 'POST',
      body,
      timeoutMs: EcaRemoteApi.TRANSCRIBE_TIMEOUT_MS,
    });
  }

  // ---------------------------------------------------------------------------
  // Trust
  // ---------------------------------------------------------------------------

  /** Set the trust mode on the server. */
  async setTrust(trust: boolean): Promise<void> {
    return this.request('/trust', {
      method: 'POST',
      body: { trust },
    });
  }

  // ---------------------------------------------------------------------------
  // MCP operations
  // ---------------------------------------------------------------------------

  /** Start an MCP server by name. */
  async mcpStartServer(name: string): Promise<void> {
    return this.request(`/mcp/${encodeURIComponent(name)}/start`, { method: 'POST' });
  }

  /** Stop an MCP server by name. */
  async mcpStopServer(name: string): Promise<void> {
    return this.request(`/mcp/${encodeURIComponent(name)}/stop`, { method: 'POST' });
  }

  /** Connect (reconnect) an MCP server by name. */
  async mcpConnectServer(name: string): Promise<void> {
    return this.request(`/mcp/${encodeURIComponent(name)}/connect`, { method: 'POST' });
  }

  /** Logout an MCP server by name. */
  async mcpLogoutServer(name: string): Promise<void> {
    return this.request(`/mcp/${encodeURIComponent(name)}/logout`, { method: 'POST' });
  }

  /** Disable an MCP server by name. */
  async mcpDisableServer(name: string): Promise<void> {
    return this.request(`/mcp/${encodeURIComponent(name)}/disable`, { method: 'POST' });
  }

  /** Enable an MCP server by name. */
  async mcpEnableServer(name: string): Promise<void> {
    return this.request(`/mcp/${encodeURIComponent(name)}/enable`, { method: 'POST' });
  }

  // ---------------------------------------------------------------------------
  // Background Jobs
  // ---------------------------------------------------------------------------

  /** List all background jobs. */
  async jobsList(): Promise<unknown> {
    return this.request('/jobs');
  }

  /** Read output from a background job. */
  async jobsReadOutput(jobId: string): Promise<unknown> {
    return this.request(`/jobs/${encodeURIComponent(jobId)}/output`);
  }

  /** Kill a running background job. */
  async jobsKill(jobId: string): Promise<unknown> {
    return this.request(`/jobs/${encodeURIComponent(jobId)}/kill`, { method: 'POST' });
  }

  // ---------------------------------------------------------------------------
  // Web Push
  // ---------------------------------------------------------------------------

  /** Fetch the server's VAPID public key (used as applicationServerKey). */
  async pushVapidPublicKey(): Promise<{ publicKey: string }> {
    return this.request<{ publicKey: string }>('/push/vapid-public-key');
  }

  /** Server-configured default push kinds, used to seed per-device settings. */
  async pushConfig(): Promise<{ kinds: string[] }> {
    return this.request<{ kinds: string[] }>('/push/config');
  }

  /** Register a browser PushSubscription with the server. */
  async pushSubscribe(subscription: unknown): Promise<void> {
    return this.request('/push/subscribe', { method: 'POST', body: subscription });
  }

  /** Remove a subscription from the server by its endpoint. */
  async pushUnsubscribe(endpoint: string): Promise<void> {
    return this.request('/push/subscribe', { method: 'DELETE', body: { endpoint } });
  }

  // ---------------------------------------------------------------------------
  // SSE
  // ---------------------------------------------------------------------------

  /** The URL for the SSE event stream. */
  sseUrl(): string {
    return `${this.baseUrl}/events`;
  }

  /** The auth password (needed by SSEClient to authenticate the stream). */
  get authPassword(): string {
    return this.password;
  }
}
