import { beforeEach, expect, it } from 'vitest';
import { TAB_TITLES, bulkClosableTabIds, isTabRenameable, useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import { workspaceSnapshot } from '../../../src/renderer/workspace-persistence.js';

const state = useWorkspaceStore.getState;
beforeEach(() => state().restore({ tabs: [], groups: [], activeTabId: null, sidebarWidth: 260 }));

it.each(['welcome', 'connections', 'settings', 'release-notes', 'activity'] as const)(
  'reuses and restores the closeable %s tab without renaming it',
  (kind) => {
    const id = state().openView(kind);
    state().openNote();
    expect(state().openView(kind)).toBe(id);
    expect(state().tabs.filter((tab) => tab.kind === kind)).toHaveLength(1);
    state().restore(workspaceSnapshot(state()));
    expect(state().activeTabId).toBe(id);
    expect(isTabRenameable(state().tabs.find((tab) => tab.id === id)!)).toBe(false);
    state().renameTab(id, 'Custom');
    expect(state().tabs.find((tab) => tab.id === id)?.title).toBe(TAB_TITLES[kind]);
    state().closeTab(id);
    expect(state().tabs.some((tab) => tab.id === id)).toBe(false);
  },
);

it('does not restore the updates tab when no feed is configured', () => {
  state().openView('settings');
  state().openView('updates');
  const snapshot = workspaceSnapshot(state());
  state().restore(snapshot, false);
  expect(state().tabs.map((tab) => tab.kind)).toEqual(['settings']);
  state().restore(snapshot, true);
  expect(state().activeTabId).toBe('updates');
});

it('renames notes and excludes pinned tabs from bulk close actions', () => {
  const a = state().openNote();
  const b = state().openNote();
  state().openNote();
  state().setTabPinned(a, true);
  state().renameTab(a, '  Work note  ');
  expect(state().tabs[0]).toMatchObject({ id: a, title: 'Work note', pinned: true });
  for (const scope of ['left', 'right', 'others', 'all'] as const) {
    expect(bulkClosableTabIds(state().tabs, b, scope)).not.toContain(a);
  }
  state().setTabPinned(a, false);
  expect(bulkClosableTabIds(state().tabs, b, 'left')).toContain(a);
});


it('deduplicates singleton views on restore and puts pinned tabs first within each split', () => {
  const welcome = state().openView('welcome');
  const note = state().openNote();
  const layout = workspaceSnapshot(state());
  state().restore({
    ...layout,
    tabs: [
      layout.tabs[0]!,
      { ...layout.tabs[0]!, id: 'duplicate' },
      { ...layout.tabs[1]!, pinned: true },
    ],
  });
  expect(state().groups[0]?.ids).toEqual([note, welcome]);
  expect(state().activeTabId).toBe(note);
});
