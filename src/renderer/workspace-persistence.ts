import { containsKnownSecretMaterial, redactText } from '../shared/redaction/index.js';
import type { LiveTab } from './stores/workspace.js';
import type { PersistedWorkspace } from '../shared/domain/index.js';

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
