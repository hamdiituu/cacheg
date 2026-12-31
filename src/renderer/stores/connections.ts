import { create } from 'zustand';
import type { ConnectionEvent, ConnectionGroup, ConnectionProfile, ConnectionState, ProfileInput, ServerDetails } from '../../shared/domain/index.js';
import { errorMessage } from '../../shared/errors/index.js';
import { canLeaveValues } from '../components/Keys/value-drafts.js';
import { confirmAction } from '../confirm-action.js';
import { useSavedLibraryStore } from './saved.js';

interface ConnectionsState {
  groups: ConnectionGroup[];
  profiles: ConnectionProfile[];
  loading: boolean;
  error: string | null;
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

export const useConnectionStore = create<ConnectionsState>()((set, get) => ({
  groups: [], profiles: [], loading: false, error: null, draftDirty: false, draftBusy: false,
  states: {},
  applyState: ({ id, state }) => set(({ states }) => {
    const next = { ...states };
    if (state.status === 'disconnected') delete next[id];
    else next[id] = state;
    return { states: next };
  }),
  connect: (id) => window.cacheg.connections.connect(id),
  disconnect: async (id) => {
    if (await canLeaveValues([id], true)) await window.cacheg.connections.disconnect(id);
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
