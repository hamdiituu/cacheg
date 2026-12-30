import { beforeEach, expect, it } from 'vitest';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';

const state = useWorkspaceStore.getState;
beforeEach(() => state().restore({ tabs: [], groups: [], activeTabId: null, sidebarWidth: 260 }));

it('opens independent notes and closes back to the most recently used survivor', () => {
  const a = state().openNote();
  const b = state().openNote();
  const c = state().openNote();
  state().setActiveTab(a);
  state().setActiveTab(c);
  state().closeTabs([b, c]);
  expect(state().activeTabId).toBe(a);
  expect(state().tabs.map((tab) => tab.id)).toEqual([a]);
});

it('supports closing every tab and opening a fresh view in an empty workspace', () => {
  const note = state().openNote();
  state().closeTab(note);
  expect(state().activeTabId).toBeNull();
  expect(state().groups).toEqual([]);
  state().openView('welcome');
  expect(state().groups[0]?.active).toBe('welcome');
});
