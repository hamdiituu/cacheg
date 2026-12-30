import { beforeEach, expect, it } from 'vitest';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import type { SavedItem } from '../../../src/shared/domain/index.js';

const item: SavedItem = { id: 's', name: 'Checklist', text: 'local note', tags: [], connectionId: 'p', folderId: null, createdAt: 0, updatedAt: 0 };
beforeEach(() => useWorkspaceStore.getState().restore({ tabs: [], groups: [], activeTabId: null, sidebarWidth: 260 }));

it('opens a saved note once and preserves the reusable content and scope', () => {
  const store = useWorkspaceStore.getState;
  const id = store().openSavedItem(item);
  store().openView('welcome');
  expect(store().openSavedItem(item)).toBe(id);
  expect(store().activeTabId).toBe(id);
  expect(store().tabs.find((tab) => tab.id === id)).toMatchObject({
    editorContent: item.text, title: item.name, connectionId: 'p', savedItemId: 's',
  });
});

it('detaches deleted saved items without closing tabs or losing edits', () => {
  const store = useWorkspaceStore.getState;
  const id = store().openSavedItem(item);
  store().updateTab(id, { editorContent: 'draft', dirty: true });
  store().detachSavedItems(['s']);
  expect(store().tabs[0]).toMatchObject({ id, savedItemId: undefined, editorContent: 'draft', dirty: true });
});
