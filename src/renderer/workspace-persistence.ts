import { containsKnownSecretMaterial, redactText } from '../shared/redaction/index.js';
import type { PersistedWorkspace } from '../shared/domain/index.js';

export function workspaceSnapshot({ tabs, activeTabId, groups, sidebarWidth }: PersistedWorkspace): PersistedWorkspace {
  return {
    tabs: tabs.map((tab) => ({
      ...tab,
      title: redactText(tab.title),
      editorContent: containsKnownSecretMaterial(tab.editorContent) ? undefined : tab.editorContent,
    })),
    activeTabId, groups, sidebarWidth,
  };
}

export function persistedWorkspaceFingerprint(state: PersistedWorkspace): string {
  return JSON.stringify(workspaceSnapshot(state));
}
