import { expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeApplicationSettings } from '../../../src/shared/domain/workspace.js';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';

it('completes partial editor, appearance and toolbar preferences without replacing valid fields', () => {
  const settings = normalizeApplicationSettings({ theme: 'system', editor: { fontSize: 18 }, toolbar: { note: false } });
  expect(settings).toEqual({
    ...DEFAULT_SETTINGS, theme: 'system',
    editor: { ...DEFAULT_SETTINGS.editor, fontSize: 18 }, toolbar: { note: false, search: true },
  });
});

it('repairs invalid nested settings and preserves valid audit retention', () => {
  const settings = normalizeApplicationSettings({
    theme: 'unknown', editor: { fontSize: 2, tabSize: 4, mouseWheelZoom: 'off', minimap: true },
    audit: { retentionDays: 31, maxEntries: 10_000_000 }, toolbar: { note: 1, search: false },
  });
  expect(settings).toEqual({
    ...DEFAULT_SETTINGS, editor: { ...DEFAULT_SETTINGS.editor, tabSize: 4, minimap: true },
    audit: { retentionDays: 31, maxEntries: DEFAULT_SETTINGS.audit.maxEntries },
    toolbar: { note: true, search: false },
  });
  expect(normalizeApplicationSettings({ confirmations: { redis: ['DEL', 1], memcached: [] } }).confirmations).toEqual({ redis: null, memcached: [] });
  expect(ipcSchemas['cacheg:settings:save'].safeParse({ settings }).success).toBe(true);
  expect(ipcSchemas['cacheg:settings:save'].safeParse({ settings: { ...settings, audit: { retentionDays: 1, maxEntries: 99 } } }).success).toBe(false);
});
