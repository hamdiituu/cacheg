import { create } from 'zustand';
import type { ConnectionEvent, ConnectionGroup, ConnectionProfile, ConnectionState, ProfileInput, ServerDetails } from '../../shared/domain/index.js';
import { errorMessage } from '../../shared/errors/index.js';
import { canLeaveValues } from '../components/Keys/value-drafts.js';
import { confirmAction } from '../confirm-action.js';
import { clearKeyListings } from './key-listings.js';
import { useSavedLibraryStore } from './saved.js';

interface ConnectionsState {
  groups: ConnectionGroup[];
  profiles: ConnectionProfile[];
  loading: boolean;
  error: string | null;
  selectedProfileId: string | null;
  selectProfile(id: string): void;
  states: Record<string, ConnectionState>;
  applyState(event: ConnectionEvent): void;
  connect(id: string): Promise<ServerDetails>;
  disconnect(id: string): Promise<void>;
  testDraft(input: ProfileInput, requestId: string, id?: string): Promise<ServerDetails>;
  cancelTest(requestId: string): Promise<void>;
  draftDirty: boolean;
  draftBusy: boolean;
  load(): Promise<void>;
  createGroup(name: string): Promise<ConnectionGroup>;
  updateGroup(group: ConnectionGroup): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  saveProfile(input: ProfileInput, id?: string): Promise<ConnectionProfile>;
  deleteProfile(id: string): Promise<void>;
}

const attempts = new Map<string, Promise<ServerDetails>>();
const disconnecting = new Map<string, Promise<void>>();

export const useConnectionStore = create<ConnectionsState>()((set, get) => ({
  groups: [], profiles: [], loading: false, error: null, draftDirty: false, draftBusy: false,
  states: {},
  selectedProfileId: null,
  selectProfile: (selectedProfileId) => set({ selectedProfileId }),
  applyState: ({ id, state }) => {
    if (state.status !== 'connected') clearKeyListings(id);
    set(({ states }) => {
      const next = { ...states };
      if ((state.status === 'disconnected' && !state.idleSeconds) || (state.status === 'error' && state.error.category === 'Cancelled')) delete next[id];
      else next[id] = state;
      return { states: next };
    });
  },
  connect: (id) => {
    const cancelled = () => ({ category: 'Cancelled', message: 'Connection attempt cancelled.' });
    const closing = disconnecting.get(id);
    if (closing) return closing.then(() => get().connect(id));
    const pending = attempts.get(id);
    if (pending) return pending;
    const live = get().states[id];
    if (live?.status === 'connected') return Promise.resolve(live.server);
    if (live?.status === 'connecting') return Promise.reject(cancelled());
    if (get().draftDirty || get().draftBusy) return Promise.reject({
      category: 'Validation', message: 'Save or discard profile changes to connect.',
    });
    get().applyState({ id, state: { status: 'connecting' } });
    const attempt = window.cacheg.connections.connect(id).then((server) => {
      if (disconnecting.has(id)) throw cancelled();
      return server;
    }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'category' in error && error.category === 'Cancelled') {
        if (get().states[id]?.status === 'connecting') get().applyState({ id, state: { status: 'disconnected' } });
      } else if (get().states[id]?.status === 'connecting') {
        get().applyState({ id, state: {
          status: 'error', error: { category: 'Unknown', message: errorMessage(error) }, durationMs: 0,
        } });
      }
      throw error;
    }).finally(() => { if (attempts.get(id) === attempt) attempts.delete(id); });
    attempts.set(id, attempt);
    return attempt;
  },
  disconnect: (id) => {
    const pending = disconnecting.get(id);
    if (pending) return pending;
    const operation = (async () => {
      if (!await canLeaveValues([id], true)) return;
      await window.cacheg.connections.disconnect(id);
      await attempts.get(id)?.catch(() => undefined);
    })().finally(() => disconnecting.delete(id));
    disconnecting.set(id, operation);
    return operation;
  },
  testDraft: (input, requestId, id) => window.cacheg.connections.test(input, requestId, id),
  cancelTest: (requestId) => window.cacheg.connections.cancelTest(requestId),
  load: async () => {
    set({ loading: true, error: null });
    try {
      const [groups, profiles] = await Promise.all([
        window.cacheg.connections.listGroups(), window.cacheg.connections.listProfiles(),
      ]);
      set({ groups, profiles });
    } catch (error) {
      set({ error: errorMessage(error) });
    } finally {
      set({ loading: false });
    }
  },
  createGroup: async (name) => {
    const group = await window.cacheg.connections.createGroup(name);
    await get().load();
    return group;
  },
  updateGroup: async ({ id, name, collapsed, sortOrder }) => {
    await window.cacheg.connections.updateGroup({ id, name, collapsed, sortOrder });
    await get().load();
  },
  deleteGroup: async (id) => {
    await window.cacheg.connections.deleteGroup(id);
    await get().load();
  },
  saveProfile: async (input, id) => {
    const api = window.cacheg.connections;
    const previous = id && get().profiles.find((profile) => profile.id === id);
    const resets = previous && (previous.host !== input.host || previous.port !== input.port
      || previous.serverType !== input.serverType || previous.username !== input.username
      || previous.database !== input.database || previous.clusterName !== input.clusterName
      || previous.tls !== input.tls || previous.caFile !== input.caFile || previous.tlsInsecure !== input.tlsInsecure
      || (!previous.readOnly && input.readOnly) || input.secret.action === 'replace' || (previous.hasSecret && input.secret.action === 'clear'));
    if (id && resets && !await canLeaveValues([id], true)) throw { category: 'Cancelled', message: 'The key edit is still open.' };
    const result = id ? await api.updateProfile(id, input) : await api.createProfile(input);
    await get().load();
    return result;
  },
  deleteProfile: async (id) => {
    if (!await canLeaveValues([id], true)) throw { category: 'Cancelled', message: 'The key edit is still open.' };
    await window.cacheg.connections.deleteProfile(id);
    await Promise.all([get().load(), useSavedLibraryStore.getState().load()]);
  },
}));

export async function canDiscardProfileDraft(): Promise<boolean> {
  const { draftDirty, draftBusy } = useConnectionStore.getState();
  if (draftBusy) return false;
  if (!draftDirty) return true;
  return confirmAction('Discard unsaved changes to this connection profile?');
}
