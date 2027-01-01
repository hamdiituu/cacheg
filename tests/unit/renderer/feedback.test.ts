import { beforeEach, expect, it } from 'vitest';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';
import { DEFAULT_SETTINGS, normalizeApplicationSettings } from '../../../src/shared/domain/index.js';
import { virtualWindow } from '../../../src/renderer/virtual-window.js';
import { keyRows } from '../../../src/renderer/components/Keys/key-names.js';
import { keyCopy, singleCopy } from '../../../src/renderer/components/Keys/copy-value.js';
import { collectionTable, jsonTable } from '../../../src/renderer/components/Keys/value-table.js';
import { parseValueJson } from '../../../src/renderer/components/Keys/value-json.js';
import { registerValueDraft, hasValueDraft } from '../../../src/renderer/components/Keys/value-drafts.js';
import { findSelection, keepValueLoaded, rememberSelection } from '../../../src/renderer/components/Keys/value-view-memory.js';
import { useSettingsStore } from '../../../src/renderer/stores/settings.js';
import { useWorkspaceStore } from '../../../src/renderer/stores/workspace.js';
import { recoverySnapshot, workspaceSnapshot } from '../../../src/renderer/workspace-persistence.js';

const workspace = useWorkspaceStore.getState;
const scope = { kind: 'redis', database: 0 } as const;

beforeEach(() => {
  useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
  workspace().restore({ tabs: [], groups: [], activeTabId: null, sidebarWidth: 260 });
});

it('clamps negative, oversized and stale viewports, even before measurement and when empty', () => {
  expect(virtualWindow(-31, 56, 10, 28, 1)).toEqual({ top: 0, first: 0, last: 2, start: 0, end: 3 });
  expect(virtualWindow(2000, 56, 10, 28, 1)).toEqual({ top: 224, first: 8, last: 10, start: 7, end: 10 });
  expect(virtualWindow(224, 56, 3, 28, 1)).toEqual({ top: 28, first: 1, last: 3, start: 0, end: 3 });
  expect(virtualWindow(224, 56, 1, 28, 0)).toEqual({ top: 0, first: 0, last: 1, start: 0, end: 1 });
  expect(virtualWindow(224, 56, 0, 28, 1)).toEqual({ top: 0, first: 0, last: 0, start: 0, end: 0 });
  expect(virtualWindow(2000, 0, 10, 28, 0)).toMatchObject({ first: 9, last: 10, start: 9, end: 10 });
});

it('returns real key rows for a negative start and never exposes an undefined row', () => {
  const rows = keyRows([{ binary: 'a:1' }, { binary: 'a:2' }, { binary: 'b' }], true, new Set(), true);
  expect(rows.at(-1)).toBeUndefined();
  expect(rows.at(0.5)).toBeUndefined();
  expect(rows.slice(-4, 999)).toEqual([rows.at(0), rows.at(1), rows.at(2), rows.at(3)]);
  expect(rows.slice(999, 1000)).toEqual([]);
});

it('defaults to both tables, validates preferences and stamps the defaults on new tabs only', () => {
  expect(normalizeApplicationSettings({ views: { keys: 'bad' } }).views).toEqual({ keys: 'table', values: 'table' });
  const first = workspace().openKeys('first');
  const settings = normalizeApplicationSettings({ views: { keys: 'list', values: 'plain' } });
  expect(ipcSchemas['cacheg:settings:save'].safeParse({ settings }).success).toBe(true);
  expect(ipcSchemas['cacheg:settings:save'].safeParse({ settings: { ...settings, views: { keys: 'plain', values: 'list' } } }).success).toBe(false);
  useSettingsStore.setState({ settings });
  const second = workspace().openKeys('second');
  expect(workspace().tabs.find(({ id }) => id === first)).toMatchObject({ keyView: 'table', valueView: 'table' });
  expect(workspace().tabs.find(({ id }) => id === second)).toMatchObject({ keyView: 'list', valueView: 'plain' });
});

it('copies full text, exact decoded JSON strings and original tokens, hex and field names', () => {
  const longText = ' leading\n' + 'x'.repeat(200) + ' trailing\t';
  const source = '[{"city":"A\\u0062","count":-0.00e+02,"available":false,"missing":null,"nested":{ "x": 1 }}]';
  const row = jsonTable(source, parseValueJson(source)!)!.rows[0]!;
  const copy = (field: string) => row.copy(JSON.stringify([field, 1]), field)?.read();
  expect(['city', 'count', 'available', 'missing', 'nested'].map(copy)).toEqual(['Ab', '-0.00e+02', 'false', 'null', '{ "x": 1 }']);
  const hash = collectionTable('hash', [[{ kind: 'bytes', value: btoa(' name ') }, { kind: 'bytes', value: btoa(longText) }],
    [{ kind: 'bytes', value: btoa('\xff\0') }, { kind: 'omitted', value: 999 }]])!;
  expect(hash.rows[0]!.copy('0', 'Field')?.read()).toBe(' name ');
  expect(hash.rows[0]!.copy('1', 'Value')?.read()).toBe(longText);
  expect(hash.rows[1]!.copy('0', 'Field')).toMatchObject({ label: 'Copy field name as hex' });
  expect(hash.rows[1]!.copy('0', 'Field')?.read()).toBe('ff 00');
  expect(hash.rows[1]!.copy('1', 'Value')).toBeUndefined();
  expect(keyCopy({ binary: ' exact\nkey ' }, scope).read()).toBe(' exact\nkey ');
  expect(keyCopy({ binary: 'abc' }, { kind: 'hazelcast', map: 'map' }).read()).toBe('61 62 63');
  expect(keyCopy({ binary: '\0\0\0\x01', label: 'order:1', keyType: 'String' }, { kind: 'hazelcast', map: 'map' }))
    .toMatchObject({ label: 'Copy key name' });
  expect(keyCopy({ binary: '\0\0\0\x01', label: 'order:1', keyType: 'String' }, { kind: 'hazelcast', map: 'map' }).read()).toBe('order:1');
  expect(singleCopy({ bytes: btoa('partial'), rawOnly: false, truncated: true }, 'partial')).toBeUndefined();
  expect(singleCopy({ bytes: btoa('"A\\u0062"'), rawOnly: false, truncated: false }, '"A\\u0062"')?.read()).toBe('Ab');
});

it('opens value tabs next to the active one and focuses an exact match in its scope', () => {
  const note = workspace().openNote();
  const first = workspace().openValue('profile', { scope, entry: { binary: 'first' } });
  const second = workspace().openValue('profile', { scope, entry: { binary: 'second' } });
  expect(workspace().tabs.map(({ id }) => id)).toEqual([note, first, second]);
  expect(workspace().openValue('profile', { scope, entry: { binary: 'first' } })).toBe(first);
  const other = workspace().openValue('profile', { scope: { ...scope, database: 1 }, entry: { binary: 'first' } });
  expect(workspace().tabs.map(({ id }) => id)).toEqual([note, first, other, second]);
});

it('holds only dirty or writing hidden tabs and finds the previous selected item after reordering', () => {
  const stop = registerValueDraft('profile', 'tab', false, true, () => {});
  expect(keepValueLoaded(false, hasValueDraft('tab'))).toBe(true);
  expect(keepValueLoaded(false, hasValueDraft('other'))).toBe(false);
  stop();
  expect(keepValueLoaded(false, hasValueDraft('tab'))).toBe(false);
  expect(keepValueLoaded(true, false)).toBe(true);
  const finish = registerValueDraft('profile', 'tab', true, false, () => {});
  expect(keepValueLoaded(false, hasValueDraft('tab'))).toBe(true);
  finish();
  const cell = (value: string) => [{ kind: 'bytes' as const, value: btoa(value) }];
  const pick = 'large'.repeat(100);
  const before = collectionTable('set', [cell(pick), cell('other')])!.rows;
  const after = collectionTable('set', [cell('other'), cell(pick)])!.rows;
  expect(findSelection(after, rememberSelection(before[0]!))).toBe(after[1]);
});

it('recovers exact value identities in their split and keeps value tabs out of the disk snapshot', () => {
  const note = workspace().openNote();
  const first = workspace().openValue('profile', { scope, entry: { binary: '\xff\0:key' }, action: 'delete' });
  const second = workspace().openValue('profile', { scope: { ...scope, database: 2 }, entry: { binary: 'second' } });
  workspace().moveTab(second, { group: 0, edge: 'right' });
  workspace().setTabPinned(first, true);
  workspace().updateTab(note, { editorContent: 'saved note' });
  const disk = workspaceSnapshot(workspace());
  const recovery = recoverySnapshot(workspace());
  expect(ipcSchemas['cacheg:workspace:remember'].safeParse({ state: recovery }).success).toBe(true);
  expect(disk.tabs.map(({ id }) => id)).toEqual([note]);
  expect(JSON.stringify(recovery)).not.toContain('saved note');
  workspace().restore(disk, false, recovery);
  expect(workspace().activeTabId).toBe(second);
  expect(workspace().groups.map(({ ids }) => ids)).toEqual(recovery.groups.map(({ ids }) => ids));
  expect(workspace().tabs[0]).toMatchObject({ id: first, pinned: true, keyTarget: { scope, entry: { binary: '\xff\0:key' } } });
  expect(workspace().tabs[0]?.keyTarget?.action).toBeUndefined();
  expect(workspace().tabs[1]?.editorContent).toBe('saved note');
  workspace().restore(disk);
  expect(workspace().tabs.map(({ id }) => id)).toEqual([note]);
  const entry = { binary: '\0\0\0\x01', label: 'order:1', keyType: 'String' };
  workspace().openValue('profile', { scope: { kind: 'hazelcast', map: 'map' }, entry });
  const named = recoverySnapshot(workspace());
  expect(ipcSchemas['cacheg:workspace:remember'].safeParse({ state: named }).success).toBe(true);
  workspace().restore(disk, false, named);
  expect(workspace().tabs.find((tab) => tab.keyTarget)?.keyTarget?.entry).toEqual(entry);
});
