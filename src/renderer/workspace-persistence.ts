import { containsKnownSecretMaterial, redactText } from '../shared/redaction/index.js';
import type { LiveTab } from './stores/workspace.js';
import type { PersistedWorkspace, RecoveryWorkspace } from '../shared/domain/index.js';

export function workspaceSnapshot({ tabs, activeTabId, groups, sidebarWidth }: Omit<PersistedWorkspace, 'tabs'> & { tabs: LiveTab[] }): PersistedWorkspace {
  const saved = tabs.filter((tab) => !tab.keyTarget && tab.kind !== 'console' && tab.kind !== 'server-summary');
  const ids = new Set(saved.map((tab) => tab.id));
  const keptGroups = groups.map((group) => {
    const remaining = group.ids.filter((id) => ids.has(id));
    return { ...group, ids: remaining, active: remaining.includes(group.active) ? group.active : remaining[0]! };
  }).filter((group) => group.ids.length);
  const total = keptGroups.reduce((sum, group) => sum + group.weight, 0);
  const layout = keptGroups.map((group) => ({ ...group, weight: group.weight / total }));
  return {
    tabs: saved.map(({ keyAction: _keyAction, inlineKey: _inlineKey, ...tab }) => ({
      ...tab,
      title: redactText(tab.title),
      editorContent: containsKnownSecretMaterial(tab.editorContent) ? undefined : tab.editorContent,
    })),
    activeTabId: activeTabId && ids.has(activeTabId) ? activeTabId : layout[0]?.active ?? null, groups: layout, sidebarWidth,
  };
}

export function persistedWorkspaceFingerprint(state: PersistedWorkspace): string {
  return JSON.stringify(workspaceSnapshot(state));
}

const encodedNames = new WeakMap<NonNullable<LiveTab['keyTarget']>, string>();

type LiveLayout = Omit<PersistedWorkspace, 'tabs'> & { tabs: LiveTab[] };

export function recoverySnapshot({ tabs, groups, activeTabId, sidebarWidth }: LiveLayout): RecoveryWorkspace {
  return {
    tabs: tabs.map(({ id, kind, title, connectionId, pinned, keyScope, keyView, valueView, savedItemId, keyTarget }) => {
      const tab = { id, kind, title, connectionId, pinned, keyScope, keyView, valueView, savedItemId };
      if (!keyTarget) return tab;
      const { entry, scope } = keyTarget;
      const name = encodedNames.get(keyTarget) ?? btoa(entry.binary);
      encodedNames.set(keyTarget, name);
      return { ...tab, target: { scope, name, label: entry.label, keyType: entry.keyType } };
    }),
    groups, activeTabId, sidebarWidth,
  };
}

export function restoreRecovery(recovery: RecoveryWorkspace, saved: PersistedWorkspace | null): LiveLayout {
  const notes = new Map(saved?.tabs.filter((tab) => tab.kind === 'note').map((tab) => [tab.id, tab]));
  return {
    ...recovery,
    tabs: recovery.tabs.flatMap(({ target, ...tab }): LiveTab[] => {
      if (target) {
        if (tab.kind !== 'keys' || !tab.connectionId) return [];
        try {
          return [{ ...tab, keyTarget: { scope: target.scope, entry: { binary: atob(target.name), label: target.label, keyType: target.keyType } } }];
        } catch {
          return [];
        }
      }
      const note = tab.kind === 'note' ? notes.get(tab.id) : undefined;
      return [{ ...tab, editorContent: note?.editorContent, dirty: note?.dirty }];
    }),
  };
}
