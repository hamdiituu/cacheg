import { expect, it } from 'vitest';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import { workspaceSnapshot } from '../../../src/renderer/workspace-persistence.js';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';

it('clamps sidebar width to the supported range and rounds pointer values', () => {
  const store = useWorkspaceStore;
  store.getState().setSidebarWidth(100);
  expect(store.getState().sidebarWidth).toBe(180);
  store.getState().setSidebarWidth(287.6);
  expect(store.getState().sidebarWidth).toBe(288);
  store.getState().setSidebarWidth(999);
  expect(store.getState().sidebarWidth).toBe(520);
});

it('validates persisted sidebar width at the IPC boundary', () => {
  const state = workspaceSnapshot(useWorkspaceStore.getState());
  expect(ipcSchemas['cacheg:workspace:save'].safeParse({ state: { ...state, sidebarWidth: 320 } }).success).toBe(true);
  expect(ipcSchemas['cacheg:workspace:save'].safeParse({ state: { ...state, sidebarWidth: 521 } }).success).toBe(false);
});
