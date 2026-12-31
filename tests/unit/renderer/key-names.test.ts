import { expect, it } from 'vitest';
import {
  byteName, compareEntries, displayName, keyBytes, keyRows, toggleKeyGroup, type KeyEntry,
} from '../../../src/renderer/components/Keys/key-names.js';

function entry(binary: string): KeyEntry {
  return { binary };
}

it('quotes exact valid UTF-8 and distinguishes malformed bytes, escapes and controls', () => {
  expect(byteName(atob(keyBytes('café:\0\n\u202e')))).toBe('"café:\\x00\\x0a\\u{202e}"');
  expect(byteName('a:\xff')).toBe('"a:\\xff"');
  expect(byteName('a:\xfe')).toBe('"a:\\xfe"');
  expect(byteName('a:\\xff')).toBe('"a:\\\\xff"');
  expect(byteName('a:\xef\xbf\xbd')).toBe('a:�');
  expect(byteName('')).toBe('""');
  expect(byteName(' "')).toBe('" \\""');
});

it('keeps prefixes, keys equal to a prefix and empty name segments distinct', () => {
  const entries = ['a', 'a:', 'a::', 'a::\0', 'a:\xff', 'ab:one', ':root', ''].map(entry).sort(compareEntries);
  const collapsed = keyRows(entries, true, new Set()).slice(0, entries.length);
  expect(collapsed.map((row) => 'group' in row ? row.group : row.entry.binary)).toEqual(['', ':', 'a', 'a:', 'ab:']);
  const rows = keyRows(entries, true, new Set(['group:a:', 'group:a::', 'group::'])).slice(0, 20);
  expect(rows.map((row) => [row.depth, 'group' in row ? row.group : row.entry.binary])).toEqual([
    [0, ''], [0, ':'], [1, ':root'], [0, 'a'],
    [0, 'a:'], [1, 'a:'], [1, 'a::'], [2, 'a::'], [2, 'a::\0'], [1, 'a:\xff'], [0, 'ab:'],
  ]);
  expect(rows.find((row) => 'entry' in row && row.entry.binary === 'a:')?.offset).toBe(2);
  expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
});

it('preserves bytes for opaque Hazelcast names and compacts single-child prefixes', () => {
  const opaque = entry('\x00\0\xff:');
  opaque.keyType = 'Raw bytes (type 91)';
  expect(displayName(opaque)).toBe('0x0000ff3a');
  const names = ['a:b:c:one', 'a:b:c:two'].map(entry);
  const rows = keyRows(names, true, new Set(['group:a:b:c:'])).slice(0, 3);
  expect(rows[0]).toMatchObject({ count: 2 });
  expect(rows.map((row) => 'group' in row ? row.group : row.entry.binary.slice(row.offset)))
    .toEqual(['a:b:c:', 'one', 'two']);
});

it('renders ordinary text plainly and quotes ambiguous names', () => {
  for (const text of ['user:', 'café 🦀', 'a b  c']) expect(byteName(atob(keyBytes(text)))).toBe(text);
  for (const text of [' lead', 'trailing ', "single'quote"]) expect(byteName(atob(keyBytes(text)))).toBe('"' + text + '"');
  expect(byteName(atob(keyBytes('a️b')))).toBe('"a\\u{fe0f}b"');
});

it('keeps an expanded compact branch and finds its old anchor when new siblings arrive', () => {
  const first = ['a:deep:middle', 'a:deep:last'].map(entry).sort(compareEntries);
  const collapsed = keyRows(first, true, new Set());
  const group = collapsed.at(0)!;
  if (!('group' in group)) throw new Error('Expected compact group');
  const expanded = toggleKeyGroup(new Set(), group);
  const old = keyRows(first, true, expanded);
  const anchor = old.at(2)!;
  const next = [...first, entry('a:above:leaf'), entry('a:deep:first')].sort(compareEntries);
  const rows = keyRows(next, true, expanded);
  expect(rows.slice(0, 3).map((row) => row.id)).toEqual(['group:a:', 'group:a:above:', 'group:a:deep:']);
  expect(rows.indexOf(anchor)).toBe(5);
  expect(rows.at(rows.indexOf(anchor))).toMatchObject({ id: anchor.id });
  expect(toggleKeyGroup(expanded, group).size).toBe(0);
});
