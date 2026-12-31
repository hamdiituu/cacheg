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

it('tracks connection events and forwards test credentials only to IPC', async () => {
  const server = { serverType: 'redis' as const, address: 'localhost:6379', version: '8.4.0', mode: 'standalone', durationMs: 4 };
  const test = vi.fn().mockResolvedValue(server);
  vi.stubGlobal('window', { cacheg: { connections: { test } } });
  store().applyState({ id: 'p', state: { status: 'connecting' } });
  expect(store().states.p?.status).toBe('connecting');
  store().applyState({ id: 'p', state: { status: 'connected', connectedAt: 12, server } });
  expect(store().states.p).toMatchObject({ status: 'connected', server });
  const input = { ...DEFAULT_PROFILE, secret: { action: 'replace' as const, password: 'distinctive-draft-value' } };
  await expect(store().testDraft(input, 'request', 'p')).resolves.toEqual(server);
  expect(test).toHaveBeenCalledWith(input, 'request', 'p');
  expect(JSON.stringify(store())).not.toContain('distinctive-draft-value');
  store().applyState({ id: 'p', state: { status: 'error', error: { category: 'Disconnected', message: 'Lost' }, durationMs: 4 } });
  expect(store().states.p?.status).toBe('error');
  store().applyState({ id: 'p', state: { status: 'disconnected' } });
  expect(store().states.p).toBeUndefined();
});

it('shares pending connects and clears cancellation without publishing an error', async () => {
  let reject!: (error: unknown) => void;
  const promise = new Promise<never>((_, fail) => { reject = fail; });
  const connect = vi.fn().mockReturnValue(promise);
  const disconnect = vi.fn(async () => {
    store().applyState({ id: 'p', state: { status: 'disconnected' } });
    reject({ category: 'Cancelled', message: 'Cancelled by test' });
  });
  vi.stubGlobal('window', { cacheg: { connections: { connect, disconnect } } });
  const first = store().connect('p');
  expect(store().connect('p')).toBe(first);
  expect(connect).toHaveBeenCalledTimes(1);
  const rejected = expect(first).rejects.toMatchObject({ category: 'Cancelled' });
  await store().disconnect('p');
  await rejected;
  expect(store().states.p).toBeUndefined();
});
