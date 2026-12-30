import { expect, it } from 'vitest';
import {
  byteName, compareEntries, displayName, keyBytes, keyRows, type KeyEntry,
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
