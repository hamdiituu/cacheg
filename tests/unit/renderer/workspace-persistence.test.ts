import { expect, it } from 'vitest';
import { workspaceSnapshot, persistedWorkspaceFingerprint } from '../../../src/renderer/workspace-persistence.js';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';

it('persists content, layout, pins and width while omitting ephemeral store fields', () => {
  const state = useWorkspaceStore.getState();
  const note = state.openNote();
  state.updateTab(note, { editorContent: 'draft', dirty: true });
  state.setTabPinned(note, true);
  state.moveTab(note, { group: 0, edge: 'right' });
  state.setSidebarWidth(320);
  const snapshot = workspaceSnapshot(useWorkspaceStore.getState());
  expect(ipcSchemas['cacheg:workspace:save'].parse({ state: snapshot }).state).toEqual(snapshot);
  expect(snapshot).not.toHaveProperty('recent');
  expect(snapshot.sidebarWidth).toBe(320);
  expect(snapshot.groups).toHaveLength(2);
  expect(snapshot.tabs.find((tab) => tab.id === note)).toMatchObject({ editorContent: 'draft', pinned: true, dirty: true });
  expect(persistedWorkspaceFingerprint({ ...snapshot, sidebarWidth: 321 })).not.toBe(persistedWorkspaceFingerprint(snapshot));
  state.updateTab(note, { editorContent: 'redis://u:p@host' });
  expect(JSON.stringify(workspaceSnapshot(useWorkspaceStore.getState()))).not.toContain('u:p@');
});
