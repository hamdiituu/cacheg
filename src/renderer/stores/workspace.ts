import { create } from 'zustand';
import type { EditorGroup, PersistedWorkspace, SavedItem, TabKind, WorkspaceTab } from '../../shared/domain/index.js';
import { insertTab, moveTab, reconcile, remember, restoreGroups, type Destination } from './editor-groups.js';

export const TAB_TITLES: Record<TabKind, string> = {
  welcome: 'Welcome', note: 'Untitled', connections: 'Connections', settings: 'Settings',
  activity: 'Activity Log', 'release-notes': 'Release Notes', updates: 'Updates', keys: 'Keys',
};

interface WorkspaceState extends PersistedWorkspace {
  recent: string[];
  openView(kind: Exclude<TabKind, 'note' | 'keys'>): string;
  openKeys(connectionId: string): string;
  openNote(): string;
  openSavedItem(item: SavedItem): string;
  setActiveTab(id: string): void;
  updateTab(id: string, patch: Partial<WorkspaceTab>): void;
  renameTab(id: string, title: string): void;
  setTabPinned(id: string, pinned: boolean): void;
  closeTab(id: string): void;
  closeTabs(ids: string[]): void;
  moveTab(id: string, destination: Destination): void;
  resizeGroups(groups: EditorGroup[]): void;
  setSidebarWidth(width: number): void;
  detachSavedItems(ids: string[]): void;
  restore(snapshot: PersistedWorkspace | null, updatesConfigured?: boolean): void;
}

const welcome: WorkspaceTab = { id: 'welcome', kind: 'welcome', title: 'Welcome', connectionId: null };

export const useWorkspaceStore = create<WorkspaceState>()((set, get) => {
  const layout = (patch: Partial<PersistedWorkspace>) => {
    set((state) => {
      const next = reconcile(state, patch);
      return { ...next, recent: remember(state, next) };
    });
  };
  const open = (tab: WorkspaceTab): string => {
    layout({ tabs: insertTab(get(), tab), activeTabId: tab.id });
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
    openKeys: (connectionId) => {
      const existing = get().tabs.find((tab) => tab.kind === 'keys' && tab.connectionId === connectionId);
      if (existing) {
        get().setActiveTab(existing.id);
        return existing.id;
      }
      return open({ id: crypto.randomUUID(), kind: 'keys', title: TAB_TITLES.keys, connectionId });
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
    restore: (snapshot, updatesConfigured = false) => {
      if (!snapshot) return;
      const ids = new Set<string>();
      const singleton = new Set<TabKind>();
      const keyConnections = new Set<string>();
      const accepted = snapshot.tabs.filter((tab) => {
        if (ids.has(tab.id) || (tab.kind === 'updates' && !updatesConfigured) || singleton.has(tab.kind)) return false;
        ids.add(tab.id);
        if (tab.kind === 'keys') {
          if (!tab.connectionId || keyConnections.has(tab.connectionId)) return false;
          keyConnections.add(tab.connectionId);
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
