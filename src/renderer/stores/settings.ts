import { create } from 'zustand';
import type { ApplicationSettings } from '../../shared/domain/index.js';
import { DEFAULT_SETTINGS, normalizeApplicationSettings } from '../../shared/domain/workspace.js';
import { applyThemePreference, type ThemePreference } from '../theme.js';

interface SettingsState {
  settings: ApplicationSettings;
  loaded: boolean;
  saving: boolean;
  error: string | null;
  load: () => Promise<void>;
  flush: () => Promise<void>;
  setViews: (views: Partial<ApplicationSettings['views']>) => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  setEditorFontSize: (fontSize: number) => Promise<void>;
  setEditorMouseWheelZoom: (enabled: boolean) => Promise<void>;
  setEditor: (settings: Partial<ApplicationSettings['editor']>) => Promise<void>;
  setToolbarActionVisible: (action: keyof ApplicationSettings['toolbar'], visible: boolean) => Promise<void>;
  setIdleSeconds: (seconds: number) => Promise<void>;
  setConfirmations: (change: Partial<ApplicationSettings['confirmations']>) => Promise<void>;
  setAuditSettings: (audit: ApplicationSettings['audit']) => Promise<void>;
}

const initialSettings: ApplicationSettings = structuredClone(DEFAULT_SETTINGS);
applyThemePreference(initialSettings.theme);

export const useSettingsStore = create<SettingsState>()((set, get) => {
  let pending: ApplicationSettings | null = null;
  let savingPromise: Promise<void> | null = null;

  // Save full snapshots serially. Wheel input stays responsive while the next
  // snapshot coalesces all edits made during an in-flight IPC save.
  const persist = (settings: ApplicationSettings): Promise<void> => {
    const previous = get().settings;
    pending = settings;
    if (!savingPromise) {
      savingPromise = Promise.resolve().then(async () => {
        let confirmed = previous;
        while (pending) {
          const snapshot = pending;
          pending = null;
          try {
            await window.cacheg.settings.save(snapshot);
            confirmed = snapshot;
          } catch (error) {
            // A newer snapshot includes the failed edit; let it retry without
            // replacing the user's more recent choices with an older state.
            if (!pending) {
              if (get().settings.theme !== confirmed.theme) applyThemePreference(confirmed.theme);
              set({ settings: confirmed, error: errorMessage(error) });
            }
          }
        }
        savingPromise = null;
        set({ saving: false });
      });
    }
    const completion = savingPromise;
    if (previous.theme !== settings.theme) applyThemePreference(settings.theme);
    set({ settings, saving: true, error: null });
    return completion;
  };

  return {
    settings: initialSettings,
    loaded: false,
    saving: false,
    error: null,

    flush: async () => { await savingPromise; },

    load: async () => {
      try {
        const settings = normalizeApplicationSettings(await window.cacheg.settings.load());
        applyThemePreference(settings.theme);
        set({ settings, loaded: true, error: null });
      } catch (error) {
        applyThemePreference(get().settings.theme);
        set({ loaded: true, error: errorMessage(error) });
      }
    },

    setViews: async (change) => {
      const previous = get().settings;
      const views = { ...previous.views, ...change };
      if (views.keys !== previous.views.keys || views.values !== previous.views.values) await persist({ ...previous, views });
    },

    setTheme: async (theme) => {
      if (get().settings.theme === theme) return;
      const previous = get().settings;
      await persist({ ...previous, theme });
    },

    setEditorFontSize: async (fontSize) => {
      if (!Number.isInteger(fontSize) || fontSize < 8 || fontSize > 72) return;
      const previous = get().settings;
      if (previous.editor.fontSize === fontSize) return;
      await persist({ ...previous, editor: { ...previous.editor, fontSize } });
    },

    setEditorMouseWheelZoom: async (mouseWheelZoom) => {
      const previous = get().settings;
      if (previous.editor.mouseWheelZoom === mouseWheelZoom) return;
      await persist({ ...previous, editor: { ...previous.editor, mouseWheelZoom } });
    },

    setEditor: async (editor) => {
      const previous = get().settings;
      await persist(normalizeApplicationSettings({ ...previous, editor: { ...previous.editor, ...editor } }));
    },

    setToolbarActionVisible: async (action, visible) => {
      const previous = get().settings;
      await persist({ ...previous, toolbar: { ...previous.toolbar, [action]: visible } });
    },

    setIdleSeconds: async (idleSeconds) => {
      const current = get().settings;
      if (!Number.isInteger(idleSeconds) || idleSeconds < 0 || idleSeconds > 86_400 || idleSeconds === current.connections.idleSeconds) return;
      await persist({ ...current, connections: { idleSeconds } });
    },

    setConfirmations: async (change) => {
      const previous = get().settings;
      await persist({ ...previous, confirmations: { ...previous.confirmations, ...change } });
    },

    setAuditSettings: async (audit) => {
      const previous = get().settings;
      const normalized = {
        retentionDays: Math.max(1, Math.min(36_500, Math.trunc(audit.retentionDays))),
        maxEntries: Math.max(100, Math.min(1_000_000, Math.trunc(audit.maxEntries))),
      };
      if (
        previous.audit.retentionDays === normalized.retentionDays &&
        previous.audit.maxEntries === normalized.maxEntries
      ) return;
      const settings = { ...previous, audit: normalized };
      await persist(settings);
    },
  };
});

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}
