import { create } from 'zustand';
import type { EditorGroup, KeyScope, PersistedWorkspace, RecoveryWorkspace, SavedItem, TabKind, WorkspaceTab } from '../../shared/domain/index.js';
import { insertTab, moveTab, reconcile, remember, restoreGroups, type Destination } from './editor-groups.js';

import { useSettingsStore } from './settings.js';
import { restoreRecovery } from '../workspace-persistence.js';
import { displayName, type KeyEntry } from '../components/Keys/key-names.js';
import { scopeKey } from './key-listings.js';
export const TAB_TITLES: Record<TabKind, string> = {
  welcome: 'Welcome', note: 'Untitled', connections: 'Connections', settings: 'Settings',
  activity: 'Activity Log', 'release-notes': 'Release Notes', updates: 'Updates', keys: 'Keys', console: 'Console', 'server-summary': 'Server Summary',
};

interface WorkspaceState extends PersistedWorkspace {
  recent: string[];
  openView(kind: Exclude<TabKind, 'note' | 'keys' | 'console' | 'server-summary'>): string;
  tabs: LiveTab[];
  openKeys(connectionId: string, scope?: KeyScope, action?: 'create', defaultScope?: KeyScope): string;
  openConsole(connectionId: string, scope: KeyScope): void;
  openSummary(connectionId: string): void;
  openValue(connectionId: string, target: ValueTarget): string;
  openNote(): string;
  openSavedItem(item: SavedItem): string;
  setActiveTab(id: string): void;
  updateTab(id: string, patch: Partial<LiveTab>): void;
  renameTab(id: string, title: string): void;
  setTabPinned(id: string, pinned: boolean): void;
  closeTab(id: string): void;
  closeTabs(ids: string[]): void;
  moveTab(id: string, destination: Destination): void;
  resizeGroups(groups: EditorGroup[]): void;
  setSidebarWidth(width: number): void;
  detachSavedItems(ids: string[]): void;
  restore(snapshot: PersistedWorkspace | null, updatesConfigured?: boolean, recovery?: RecoveryWorkspace | null): void;
}

export interface ValueTarget { scope: KeyScope; entry: KeyEntry; action?: 'delete' }
export interface LiveTab extends WorkspaceTab { keyTarget?: ValueTarget; inlineKey?: Pick<ValueTarget, 'scope' | 'entry'>; keyAction?: 'create' }

export const consoleTitle = (scope: KeyScope) => scope.kind === 'redis' ? `Console · DB ${scope.database}` : 'Console';

const welcome: WorkspaceTab = { id: 'welcome', kind: 'welcome', title: 'Welcome', connectionId: null };

export const useWorkspaceStore = create<WorkspaceState>()((set, get) => {
  const layout = (patch: Partial<Omit<PersistedWorkspace, 'tabs'> & { tabs: LiveTab[] }>) => {
    set((state) => {
      const next = reconcile(state, patch);
      return { ...next, recent: remember(state, next) };
    });
  };
  const withViews = (tab: LiveTab): LiveTab => {
    if (tab.kind !== 'keys') return tab;
    const { keys, values } = useSettingsStore.getState().settings.views;
    return { ...tab, keyView: tab.keyView ?? keys, valueView: tab.valueView ?? values };
  };
  const open = (tab: LiveTab): string => {
    layout({ tabs: insertTab(get(), withViews(tab)), activeTabId: tab.id });
    return tab.id;
  };
  return {
    tabs: [welcome], activeTabId: welcome.id, groups: restoreGroups([welcome], welcome.id, null),
    sidebarWidth: 260, recent: [welcome.id],
    openView: (kind) => {
      const existing = get().tabs.find((tab) => tab.kind === kind);
      if (existing) {
        get().setActiveTab(existing.id);
        return existing.id;
      }
      return open({ id: kind, kind, title: TAB_TITLES[kind], connectionId: null });
    },
    openKeys: (connectionId, requestedScope, keyAction, defaultScope) => {
      const state = get();
      const requested = requestedScope && scopeKey(requestedScope);
      const candidates = state.tabs.filter((tab) => {
        if (tab.kind !== 'keys' || tab.connectionId !== connectionId || tab.keyTarget) return false;
        const scope = tab.keyScope ?? defaultScope;
        return !requested || (scope && scopeKey(scope) === requested);
      });
      const existing = state.recent.map((id) => candidates.find((tab) => tab.id === id)).find(Boolean) ?? candidates[0];
      if (existing) {
        if (keyAction) state.updateTab(existing.id, { keyAction });
        state.setActiveTab(existing.id);
        return existing.id;
      }
      const keyScope = requested === (defaultScope && scopeKey(defaultScope)) ? undefined : requestedScope;
      const title = keyScope?.kind === 'redis' ? `Keys · DB ${keyScope.database}`
        : keyScope?.kind === 'hazelcast' ? `Keys · ${keyScope.map}`.slice(0, 120) : TAB_TITLES.keys;
      return open({ id: crypto.randomUUID(), kind: 'keys', title, connectionId, keyScope, keyAction });
    },
    openConsole: (connectionId, scope) => {
      if (scope.kind === 'hazelcast') return;
      open({ id: crypto.randomUUID(), kind: 'console', title: consoleTitle(scope), connectionId, keyScope: scope });
    },
    openSummary: (connectionId) => {
      const existing = get().tabs.find((tab) => tab.kind === 'server-summary' && tab.connectionId === connectionId);
      if (existing) get().setActiveTab(existing.id);
      else open({ id: crypto.randomUUID(), kind: 'server-summary', title: TAB_TITLES['server-summary'], connectionId });
    },
    openValue: (connectionId, keyTarget) => {
      const state = get();
      const existing = state.tabs.find((tab) => tab.connectionId === connectionId && tab.keyTarget
        && tab.keyTarget.entry.binary === keyTarget.entry.binary && scopeKey(tab.keyTarget.scope) === scopeKey(keyTarget.scope));
      if (existing) {
        if (keyTarget.action) state.updateTab(existing.id, { keyTarget: { ...existing.keyTarget!, action: keyTarget.action } });
        state.setActiveTab(existing.id);
        return existing.id;
      }
      const title = displayName(keyTarget.entry, 0, true).slice(0, 120).replace(/[\uD800-\uDBFF]$/, '');
      return open({ id: crypto.randomUUID(), kind: 'keys', title, connectionId, keyTarget });
    },
    openNote: () => open({ id: crypto.randomUUID(), kind: 'note', title: TAB_TITLES.note, editorContent: '', connectionId: null }),
    openSavedItem: (item) => {
      const existing = get().tabs.find((tab) => tab.savedItemId === item.id);
      if (existing) {
        get().setActiveTab(existing.id);
        return existing.id;
      }
      return open({
        id: crypto.randomUUID(), kind: 'note', title: item.name, editorContent: item.text,
        connectionId: item.connectionId, savedItemId: item.id,
      });
    },
    setActiveTab: (id) => {
      if (id !== get().activeTabId && get().tabs.some((tab) => tab.id === id)) layout({ activeTabId: id });
    },
    updateTab: (id, patch) => set((state) => ({
      tabs: state.tabs.map((tab) => tab.id === id ? { ...tab, ...patch } : tab),
    })),
    renameTab: (id, title) => {
      const clean = title.trim().slice(0, 120);
      const tab = get().tabs.find((item) => item.id === id);
      if (clean && tab && isTabRenameable(tab) && clean !== tab.title) get().updateTab(id, { title: clean, dirty: true });
    },
    setTabPinned: (id, pinned) => {
      const state = get();
      const tab = state.tabs.find((item) => item.id === id);
      const group = state.groups.find((item) => item.ids.includes(id));
      if (!tab || !group || !!tab.pinned === pinned) return;
      const tabs = state.tabs.filter((item) => item.id !== id);
      const sibling = tabs.findIndex((item) => group.ids.includes(item.id) && !item.pinned);
      const last = tabs.reduce((index, item, i) => group.ids.includes(item.id) ? i : index, -1);
      const start = state.tabs.findIndex((item) => group.ids.includes(item.id));
      tabs.splice(sibling >= 0 ? sibling : last >= 0 ? last + 1 : start, 0, { ...tab, pinned });
      layout({ tabs });
    },
    closeTab: (id) => get().closeTabs([id]),
    closeTabs: (ids) => {
      const removing = new Set(ids);
      const tabs = get().tabs.filter((tab) => !removing.has(tab.id));
      if (tabs.length) layout({ tabs });
      else set({ tabs: [], groups: [], activeTabId: null, recent: [] });
    },
    moveTab: (id, destination) => set((state) => {
      const next = moveTab(state, id, destination);
      return { ...next, recent: remember(state, next) };
    }),
    resizeGroups: (groups) => set({ groups }),
    setSidebarWidth: (width) => set({ sidebarWidth: Math.min(520, Math.max(180, Math.round(width))) }),
    detachSavedItems: (ids) => set((state) => ({
      tabs: state.tabs.map((tab) => tab.savedItemId && ids.includes(tab.savedItemId)
        ? { ...tab, savedItemId: undefined, dirty: true } : tab),
    })),
    restore: (saved, updatesConfigured = false, recovery) => {
      const snapshot = recovery ? restoreRecovery(recovery, saved) : saved;
      if (!snapshot) return;
      const ids = new Set<string>();
      const singleton = new Set<TabKind>();
      const keyConnections = new Set<string>();
      const accepted = snapshot.tabs.map(withViews).filter((tab) => {
        if (!recovery && (tab.kind === 'console' || tab.kind === 'server-summary')) return false;
        if (ids.has(tab.id) || (tab.kind === 'updates' && !updatesConfigured) || singleton.has(tab.kind)) return false;
        ids.add(tab.id);
        if (tab.keyTarget || tab.kind === 'console' || tab.kind === 'server-summary') return !!tab.connectionId;
        if (tab.kind === 'keys') {
          const key = JSON.stringify([tab.connectionId, tab.keyScope && scopeKey(tab.keyScope)]);
          if (!tab.connectionId || keyConnections.has(key)) return false;
          keyConnections.add(key);
        } else if (tab.kind !== 'note') singleton.add(tab.kind);
        return true;
      });
      const active = accepted.find((tab) => tab.id === snapshot.activeTabId)?.id ?? accepted[0]?.id ?? null;
      const byId = new Map(accepted.map((tab) => [tab.id, tab]));
      const groups = restoreGroups(accepted, active, snapshot.groups).map((group) => ({
        ...group,
        ids: [...group.ids.filter((id) => byId.get(id)?.pinned), ...group.ids.filter((id) => !byId.get(id)?.pinned)],
      }));
      const tabs = groups.flatMap((group) => group.ids.map((id) => byId.get(id)!));
      set({
        tabs, activeTabId: active, groups,
        sidebarWidth: Math.min(520, Math.max(180, snapshot.sidebarWidth)), recent: active ? [active] : [],
      });
    },
  };
});

export function isTabRenameable(tab: WorkspaceTab): boolean {
  return tab.kind === 'note';
}

export function bulkClosableTabIds(
  tabs: WorkspaceTab[], tabId: string, scope: 'left' | 'right' | 'others' | 'all',
): string[] {
  const index = tabs.findIndex((tab) => tab.id === tabId);
  return tabs.filter((tab, i) => !tab.pinned && (
    scope === 'all' || (scope === 'others' && i !== index)
    || (scope === 'left' && i < index) || (scope === 'right' && i > index)
  )).map((tab) => tab.id);
}
