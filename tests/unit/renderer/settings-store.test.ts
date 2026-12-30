import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../../src/shared/domain/workspace.js';
import { useSettingsStore } from '../../../src/renderer/stores/settings.js';

const save = vi.fn();

describe('renderer settings store', () => {
  beforeEach(() => {
    save.mockReset();
    vi.stubGlobal('window', {
      cacheg: {
        settings: {
          save,
          load: vi.fn(),
        },
      },
    });
    useSettingsStore.setState({
      settings: structuredClone(DEFAULT_SETTINGS),
      loaded: true,
      saving: false,
      error: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists editor and audit preferences without replacing other settings', async () => {
    save.mockResolvedValue(undefined);
    await useSettingsStore.getState().setEditorFontSize(18);
    await useSettingsStore.getState().setEditorMouseWheelZoom(false);
    await useSettingsStore.getState().setAuditSettings({ retentionDays: 14, maxEntries: 1000 });
    expect(useSettingsStore.getState().settings.editor).toEqual({ ...DEFAULT_SETTINGS.editor, fontSize: 18, mouseWheelZoom: false });
    expect(useSettingsStore.getState().settings.audit).toEqual({ retentionDays: 14, maxEntries: 1000 });
    expect(save.mock.lastCall?.[0]).toEqual(useSettingsStore.getState().settings);
  });

  it('coalesces rapid font edits and serializes them with other preferences', async () => {
    const firstSave = deferredSave();
    save.mockReturnValueOnce(firstSave.promise).mockResolvedValue(undefined);
    const first = useSettingsStore.getState().setEditorFontSize(14);
    await Promise.resolve();
    const edits = [
      useSettingsStore.getState().setEditorFontSize(15),
      useSettingsStore.getState().setEditorFontSize(16),
      useSettingsStore.getState().setAuditSettings({ retentionDays: 14, maxEntries: 1000 }),
      useSettingsStore.getState().setEditorMouseWheelZoom(false),
    ];
    expect(save).toHaveBeenCalledOnce();
    expect(useSettingsStore.getState().settings.editor.fontSize).toBe(16);
    firstSave.resolve();
    await Promise.all([first, ...edits]);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.lastCall?.[0].editor).toEqual({ ...DEFAULT_SETTINGS.editor, fontSize: 16, mouseWheelZoom: false });
    expect(save.mock.lastCall?.[0].audit.maxEntries).toBe(1000);
    expect(useSettingsStore.getState().saving).toBe(false);
  });

  it('does not roll back newer edits when an older save fails', async () => {
    const firstSave = deferredSave();
    save.mockReturnValueOnce(firstSave.promise).mockResolvedValue(undefined);
    const first = useSettingsStore.getState().setEditorFontSize(14);
    await Promise.resolve();
    const newer = useSettingsStore.getState().setEditorFontSize(20);
    const toolbar = useSettingsStore.getState().setToolbarActionVisible('search', false);
    firstSave.reject(new Error('temporary failure'));
    await Promise.all([first, newer, toolbar]);
    expect(save.mock.lastCall?.[0].editor.fontSize).toBe(20);
    expect(useSettingsStore.getState().settings.toolbar.search).toBe(false);
    expect(useSettingsStore.getState().error).toBeNull();
  });

  it('rolls back a failed final font save to the last confirmed snapshot', async () => {
    const firstSave = deferredSave();
    save.mockReturnValueOnce(firstSave.promise).mockRejectedValue(new Error('disk full'));
    const first = useSettingsStore.getState().setEditorFontSize(14);
    await Promise.resolve();
    const newer = useSettingsStore.getState().setEditorFontSize(20);
    firstSave.resolve();
    await Promise.all([first, newer]);
    expect(useSettingsStore.getState().settings.editor.fontSize).toBe(14);
    expect(useSettingsStore.getState().saving).toBe(false);
    expect(useSettingsStore.getState().error).toBe('disk full');
  });

  it('rejects invalid font sizes without saving', async () => {
    for (const fontSize of [7, 73, 12.5, NaN, Infinity]) {
      await useSettingsStore.getState().setEditorFontSize(fontSize);
    }
    expect(save).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.editor.fontSize).toBe(13);
  });

  it('persists toolbar action visibility independently and permits hiding all actions', async () => {
    save.mockResolvedValue(undefined);

    await useSettingsStore.getState().setToolbarActionVisible('note', false);
    await useSettingsStore.getState().setToolbarActionVisible('search', false);

    expect(useSettingsStore.getState().settings.toolbar).toEqual({
      note: false,
      search: false,
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[0]?.[0].toolbar).toEqual({
      note: false,
      search: true,
    });
  });

  it('rolls back a failed toolbar visibility change', async () => {
    save.mockRejectedValue(new Error('settings unavailable'));

    await useSettingsStore.getState().setToolbarActionVisible('note', false);

    expect(useSettingsStore.getState().settings.toolbar).toEqual(DEFAULT_SETTINGS.toolbar);
    expect(useSettingsStore.getState().saving).toBe(false);
    expect(useSettingsStore.getState().error).toBe('settings unavailable');
  });

});

function deferredSave() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
