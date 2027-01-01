import type { KeyScope, KeyView, ValueView } from './keys.js';

export const PERSISTED_TAB_KINDS = ['welcome', 'note', 'connections', 'settings', 'activity', 'release-notes', 'updates', 'keys'] as const;
export const TAB_KINDS = [...PERSISTED_TAB_KINDS, 'console', 'server-summary'] as const;
export type TabKind = typeof TAB_KINDS[number];

export interface WorkspaceTab {
  id: string;
  kind: TabKind;
  title: string;
  pinned?: boolean;
  keyView?: KeyView;
  keyScope?: KeyScope;
  valueView?: ValueView;
  editorContent?: string;
  savedItemId?: string;
  connectionId: string | null;
  dirty?: boolean;
}

export interface EditorGroup {
  ids: string[];
  active: string;
  weight: number;
}

export interface PersistedWorkspace {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  groups: EditorGroup[];
  sidebarWidth: number;
}

export interface RecoveryWorkspace extends Omit<PersistedWorkspace, 'tabs'> {
  tabs: (Omit<WorkspaceTab, 'editorContent' | 'dirty'> & { target?: { scope: KeyScope; name: string; label?: string; keyType?: string } })[];
}

export interface ApplicationSettings {
  theme: 'dark' | 'light' | 'system';
  views: { keys: KeyView; values: ValueView };
  editor: {
    fontSize: number;
    mouseWheelZoom: boolean;
    tabSize: number;
    wordWrap: boolean;
    minimap: boolean;
  };
  connections: { idleSeconds: number };
  audit: { retentionDays: number; maxEntries: number };
  toolbar: { note: boolean; search: boolean };
  /** Console commands that ask first. Null means the built-in defaults, which Rust holds. */
  confirmations: { redis: string[] | null; memcached: string[] | null };
}

export const DEFAULT_SETTINGS: ApplicationSettings = {
  theme: 'dark',
  views: { keys: 'table', values: 'table' },
  editor: { fontSize: 13, mouseWheelZoom: true, tabSize: 2, wordWrap: false, minimap: false },
  connections: { idleSeconds: 300 },
  audit: { retentionDays: 90, maxEntries: 50_000 },
  toolbar: { note: true, search: true },
  confirmations: { redis: null, memcached: null },
};

export function normalizeApplicationSettings(input: unknown): ApplicationSettings {
  const object = (value: unknown): Record<string, unknown> => (
    value && typeof value === 'object' ? value as Record<string, unknown> : {}
  );
  const integer = (value: unknown, min: number, max: number, fallback: number) => (
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback
  );
  const flag = (value: unknown, fallback: boolean) => typeof value === 'boolean' ? value : fallback;
  const { theme, editor, audit, toolbar, connections, confirmations, views } = object(input);
  const names = (value: unknown) => Array.isArray(value) && value.every((name) => typeof name === 'string') ? value as string[] : null;
  const e = object(editor);
  const a = object(audit);
  return {
    theme: theme === 'light' || theme === 'system' ? theme : 'dark',
    views: { keys: object(views).keys === 'list' ? 'list' : 'table', values: object(views).values === 'plain' ? 'plain' : 'table' },
    editor: {
      fontSize: integer(e.fontSize, 8, 72, DEFAULT_SETTINGS.editor.fontSize),
      mouseWheelZoom: flag(e.mouseWheelZoom, DEFAULT_SETTINGS.editor.mouseWheelZoom),
      tabSize: integer(e.tabSize, 1, 16, DEFAULT_SETTINGS.editor.tabSize),
      wordWrap: flag(e.wordWrap, DEFAULT_SETTINGS.editor.wordWrap),
      minimap: flag(e.minimap, DEFAULT_SETTINGS.editor.minimap),
    },
    toolbar: { note: flag(object(toolbar).note, true), search: flag(object(toolbar).search, true) },
    connections: { idleSeconds: integer(object(connections).idleSeconds, 0, 86_400, DEFAULT_SETTINGS.connections.idleSeconds) },
    audit: {
      retentionDays: integer(a.retentionDays, 1, 36_500, DEFAULT_SETTINGS.audit.retentionDays),
      maxEntries: integer(a.maxEntries, 100, 1_000_000, DEFAULT_SETTINGS.audit.maxEntries),
    },
    confirmations: { redis: names(object(confirmations).redis), memcached: names(object(confirmations).memcached) },
  };
}
