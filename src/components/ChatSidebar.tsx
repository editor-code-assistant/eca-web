/**
 * ChatSidebar — displays a list of chats in a left sidebar panel.
 *
 * On desktop (≥768px): always visible as a fixed-width left column.
 * On mobile (<768px): hidden off-screen, toggled via a hamburger button
 * rendered in the connection bar area.
 *
 * Chat data (entries + selectedId) is owned by the parent and passed as props.
 * Actions (select, new, delete) are forwarded to the WebBridge.
 */

import { useCallback } from 'react';
import type { WebBridge } from '../bridge/transport';
import type { ChatEntry, WorkspaceFolder } from '../bridge/types';
import { PUSH_KINDS, PUSH_KIND_LABELS, type PushKind, type PushState } from '../push/push';
import './ChatSidebar.css';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ChatSidebarProps {
  bridge: WebBridge | null;
  chats: ChatEntry[];
  selectedId: string | null;
  /** Workspace folders from the current server session (may be plain path strings). */
  workspaceFolders?: (WorkspaceFolder | string)[];
  /** Whether the mobile drawer is open (controlled by parent). */
  mobileOpen: boolean;
  /** Called when the mobile drawer should close (backdrop tap, item select). */
  onMobileClose: () => void;
  /** Current trust mode state. */
  trust?: boolean;
  /** Called when the user toggles trust mode. */
  onToggleTrust?: () => void;
  /** The active connection's web-push state (undefined or `unsupported` hides the toggle). */
  pushState?: PushState;
  /** Called when the user toggles push notifications. */
  onTogglePush?: () => void;
  /** What this device is notified about (null: not chosen yet, all of them). */
  pushKinds?: PushKind[] | null;
  /** Called when the user changes what this device is notified about. */
  onPushKindsChange?: (kinds: PushKind[]) => void;
}

// ---------------------------------------------------------------------------
// Hamburger toggle (rendered separately in the connection bar)
// ---------------------------------------------------------------------------

export function ChatSidebarToggle({ onClick }: { onClick: () => void }) {
  return (
    <button
      className="chat-sidebar-toggle"
      onClick={onClick}
      title="Toggle chat list"
      aria-label="Toggle chat list"
    >
      <i className="codicon codicon-three-bars" />
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main sidebar component
// ---------------------------------------------------------------------------

export function ChatSidebar({ bridge, chats = [], selectedId, workspaceFolders = [], mobileOpen, onMobileClose, trust = false, onToggleTrust, pushState, onTogglePush, pushKinds, onPushKindsChange }: ChatSidebarProps) {
  const handleSelect = useCallback(
    (chatId: string) => {
      bridge?.selectChat(chatId);
      onMobileClose();
    },
    [bridge, onMobileClose],
  );

  const handleNewChat = useCallback(() => {
    bridge?.newChat();
    onMobileClose();
  }, [bridge, onMobileClose]);

  const handleClearHistory = useCallback(
    (chatId: string) => {
      bridge?.clearChatHistory(chatId);
    },
    [bridge],
  );

  const handleDeleteChat = useCallback(
    (chatId: string, title: string) => {
      // The sidebar lists the server's chat history, so removing an entry
      // permanently deletes the chat. Confirm before doing so.
      if (window.confirm(`Permanently delete chat "${title}"?`)) {
        bridge?.closeChat(chatId);
      }
    },
    [bridge],
  );



  return (
    <>
      {/* Mobile overlay backdrop */}
      <div
        className={`chat-sidebar-overlay ${mobileOpen ? 'visible' : ''}`}
        onClick={onMobileClose}
      />

      {/* Sidebar panel */}
      <div className={`chat-sidebar ${mobileOpen ? 'open' : ''}`}>
        {workspaceFolders.length > 0 && (() => {
          const folder = workspaceFolders[0];
          // Server sends workspace folders as plain path strings OR {name, uri} objects
          const fullPath = typeof folder === 'string' ? folder : (folder.uri?.replace(/^file:\/\//, '') ?? folder.name ?? '');
          const displayName = (typeof folder === 'string' ? null : folder.name) || fullPath.split('/').filter(Boolean).pop() || fullPath;
          return (
            <div className="chat-sidebar-workspace" title={fullPath}>
              <i className="codicon codicon-folder" />
              <span className="chat-sidebar-workspace-name">{displayName}</span>
            </div>
          );
        })()}

        <div className="chat-sidebar-header">
          <span className="chat-sidebar-title">Chats</span>
          <button
            className="chat-sidebar-new"
            onClick={handleNewChat}
            title="New chat"
          >
            <i className="codicon codicon-add" />
          </button>
        </div>

        <div className="chat-sidebar-list">
          {chats.length === 0 ? (
            <div className="chat-sidebar-empty">
              <i className="codicon codicon-comment-discussion" />
              <span>No chats yet</span>
            </div>
          ) : (
            chats.map((chat) => (
              <div
                key={chat.id}
                className={`chat-sidebar-item ${chat.id === selectedId ? 'active' : ''}`}
              >
                <button
                  className="chat-sidebar-item-main"
                  onClick={() => handleSelect(chat.id)}
                  title={chat.title}
                >
                  <i className="codicon codicon-comment chat-sidebar-icon" />
                  <span className="chat-sidebar-label">{chat.title}</span>
                  {chat.status === 'running' && (
                    <span className="chat-sidebar-status running" />
                  )}
                </button>
                <div className="chat-sidebar-item-actions">
                  <button
                    className="chat-sidebar-action"
                    onClick={(e) => { e.stopPropagation(); handleClearHistory(chat.id); }}
                    title="Clear messages"
                    aria-label="Clear chat messages"
                  >
                    <i className="codicon codicon-trash" />
                  </button>
                  <button
                    className="chat-sidebar-action chat-sidebar-action-close"
                    onClick={(e) => { e.stopPropagation(); handleDeleteChat(chat.id, chat.title); }}
                    title="Delete chat"
                    aria-label="Delete chat"
                  >
                    <i className="codicon codicon-close" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>

        {onToggleTrust && (
          <button
            className={`chat-sidebar-trust ${trust ? 'trust-on' : 'trust-off'}`}
            onClick={onToggleTrust}
            title={trust
              ? 'Trust ON — tool calls are auto-accepted'
              : 'Trust OFF — tool calls require approval'}
          >
            <i className={`codicon ${trust ? 'codicon-unlock' : 'codicon-lock'}`} />
            <span className="chat-sidebar-trust-label">
              Trust {trust ? 'ON' : 'OFF'}
            </span>
            <span className={`chat-sidebar-trust-dot ${trust ? 'on' : 'off'}`} />
          </button>
        )}

        {onTogglePush && pushState && pushState !== 'unsupported' && (() => {
          const on = pushState === 'on';
          // Shown, not hidden or disabled: a touch screen has no tooltip to tell why.
          const hint = pushState === 'denied' ? 'Blocked: allow notifications in the browser\'s site settings.'
            : pushState === 'unavailable' ? 'This ECA predates notifications.'
            : pushState === 'homescreen' ? 'Add ECA to your Home Screen to get notifications.'
            : null;
          const usable = on || pushState === 'off';
          return (
            <>
              <button
                className={`chat-sidebar-notify ${on ? 'notify-on' : 'notify-off'}`}
                onClick={usable ? onTogglePush : undefined}
                aria-pressed={on}
                aria-disabled={!usable}
                aria-describedby={hint ? 'chat-sidebar-notify-hint' : undefined}
                title={on ? 'Notifications ON — this device is told when a chat of this server needs you'
                  : pushState === 'pending' ? 'Working…'
                  : hint ?? 'Notifications OFF — be told on this device when a chat of this server needs you'}
              >
                <i className={`codicon ${on ? 'codicon-bell' : 'codicon-bell-slash'}`} />
                <span className="chat-sidebar-notify-label">
                  {on ? 'Notifications ON'
                    : pushState === 'denied' ? 'Notifications blocked'
                    : pushState === 'pending' ? 'Notifications…'
                    : usable ? 'Notifications OFF'
                    : 'Notifications unavailable'}
                </span>
                <span className={`chat-sidebar-notify-dot ${on ? 'on' : 'off'}`} />
              </button>
              {hint && <div id="chat-sidebar-notify-hint" className="chat-sidebar-notify-hint">{hint}</div>}
            </>
          );
        })()}

        {pushState === 'on' && onPushKindsChange && (
          <div className="chat-sidebar-kinds" role="group" aria-label="Notify me when">
            {PUSH_KINDS.map((kind) => {
              const kinds = pushKinds ?? [...PUSH_KINDS];
              const checked = kinds.includes(kind);
              return (
                <label key={kind} className="chat-sidebar-kind">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onPushKindsChange(checked
                      ? kinds.filter((k) => k !== kind)
                      : PUSH_KINDS.filter((k) => k === kind || kinds.includes(k)))}
                  />
                  <span>{PUSH_KIND_LABELS[kind]}</span>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

export { type ChatSidebarProps };
