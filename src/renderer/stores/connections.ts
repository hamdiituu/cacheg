import { create } from 'zustand';
import type { ConnectionGroup, ConnectionProfile, ProfileInput } from '../../shared/domain/index.js';
import { errorMessage } from '../../shared/errors/index.js';
import { confirmAction } from '../confirm-action.js';
import { useSavedLibraryStore } from './saved.js';

interface ConnectionsState {
  groups: ConnectionGroup[];
  profiles: ConnectionProfile[];
  loading: boolean;
  error: string | null;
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
    const result = id ? await api.updateProfile(id, input) : await api.createProfile(input);
    await get().load();
    return result;
  },
  deleteProfile: async (id) => {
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
