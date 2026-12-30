import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useConnectionStore } from '../../../src/renderer/stores/connections.js';
import { DEFAULT_PROFILE } from '../../../src/renderer/components/Connections/connection-draft.js';

const store = useConnectionStore.getState;
const profile = { ...DEFAULT_PROFILE, name: 'Dev', hasSecret: true, id: 'p', createdAt: 1, updatedAt: 1 };
const group = { id: 'g', name: 'Group', collapsed: false, sortOrder: 0, createdAt: 1 };

beforeEach(() => useConnectionStore.setState({ profiles: [], groups: [], loading: false, error: null }));
afterEach(() => vi.unstubAllGlobals());

it('distinguishes loading from an empty profile list and reports backend failure', async () => {
  const listProfiles = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('read failed'));
  vi.stubGlobal('window', { cacheg: { connections: { listProfiles, listGroups: async () => [] } } });
  const loading = store().load();
  expect(store().loading).toBe(true);
  await loading;
  expect(store()).toMatchObject({ loading: false, profiles: [], error: null });
  await store().load();
  expect(store()).toMatchObject({ loading: false, error: 'read failed' });
});

it('refreshes public profiles and groups after mutations', async () => {
  const createProfile = vi.fn().mockResolvedValue(profile);
  const updateGroup = vi.fn().mockResolvedValue(undefined);
  const listGroups = vi.fn().mockResolvedValue([group]).mockResolvedValueOnce([]);
  vi.stubGlobal('window', { cacheg: { connections: { createProfile, updateGroup, listGroups, listProfiles: async () => [profile] } } });
  const saved = await store().saveProfile({ ...DEFAULT_PROFILE, name: 'Dev', secret: { action: 'replace', password: 'fake' } });
  expect(saved).toEqual(profile);
  expect(store().profiles).toEqual([profile]);
  expect(JSON.stringify(store().profiles)).not.toContain('fake');
  await store().updateGroup(group);
  expect(updateGroup).toHaveBeenCalledWith({ id: 'g', name: 'Group', collapsed: false, sortOrder: 0 });
  expect(store().groups).toEqual([group]);
});
