import { expect, it } from 'vitest';
import { detailRequirement, filterKeys, sortKeys, tableColumns, type KeyFilters } from '../../../src/renderer/components/Keys/key-table.js';
import type { KeyMetadata } from '../../../src/shared/domain/keys.js';

const metadata = (kind: string, millis: number | null, size: number): KeyMetadata => ({
  kind, ttl: millis === null ? { state: 'persistent' } : { state: 'expiresAt', millis },
  size, sizeKind: 'memory', exists: true,
});

it('offers the fields each server can supply efficiently', () => {
  expect(tableColumns('redis')).toEqual(['name', 'type', 'ttl', 'size']); // Redis and Valkey
  expect(tableColumns('memcached')).toEqual(['name', 'type', 'ttl', 'size']);
  expect(tableColumns('hazelcast')).toEqual(['name', 'type']);
});

it('sorts raw names losslessly and uses decoded Hazelcast names when present', () => {
  const entries = [{ binary: 'a:\0\xff' }, { binary: 'a:' }, { binary: 'a:\0\xfe' }];
  expect(sortKeys(entries, 'redis', { column: 'name', direction: 'ascending' }, new Map()))
    .toEqual([entries[1], entries[2], entries[0]]);
  expect(sortKeys([{ binary: 'z', label: 'a' }, { binary: 'a', label: 'z' }], 'hazelcast',
    { column: 'name', direction: 'ascending' }, new Map()).map((entry) => entry.label)).toEqual(['a', 'z']);
});

it('sorts known details numerically and keeps unknowns last in arrival order in both directions', () => {
  const entries = ['unseen2', 'large', 'unseen1', 'small', 'persistent'].map((binary) => ({ binary }));
  const cache = new Map([
    ['large', metadata('list', 8000, 100)], ['small', metadata('string', 1000, 9)],
    ['persistent', metadata('hash', null, 40)],
  ]);
  const sort = { column: 'ttl', direction: 'ascending' } as const;
  const order = sortKeys(entries, 'redis', sort, cache, 0);
  expect(order.map((entry) => entry.binary)).toEqual(['small', 'large', 'persistent', 'unseen2', 'unseen1']);
  expect(sortKeys(entries, 'redis', { column: 'size', direction: 'descending' }, cache, 0).map((entry) => entry.binary))
    .toEqual(['large', 'persistent', 'small', 'unseen2', 'unseen1']);
  cache.set('unseen1', metadata('string', 500, 3));
  expect(order[4]?.binary).toBe('unseen1');
  expect(sortKeys(entries, 'redis', sort, cache, 0)[0]?.binary).toBe('unseen1');
});

it('uses snapshot sizes and serialized Hazelcast key types without metadata requests', () => {
  const a = { binary: 'a:', snapshot: metadata('item', 50, 42), keyType: 'String' };
  const b = { binary: 'b:', snapshot: metadata('item', 30, 10), keyType: 'Integer' };
  expect(sortKeys([a, b], 'memcached', { column: 'size', direction: 'ascending' }, new Map(), 0)).toEqual([b, a]);
  expect(sortKeys([a, b], 'hazelcast', { column: 'type', direction: 'ascending' }, new Map())).toEqual([b, a]);
});

it('filters shown names, finite TTLs, persistence and sizes with AND', () => {
  const now = 1_000_000;
  const entries = [
    { binary: 'prefix:\xff' }, { binary: 'prefix:persist' }, { binary: 'prefix:expired' },
    { binary: 'prefix:vanished' }, { binary: 'prefix:large' }, { binary: 'prefix:unread' },
  ];
  const cache = new Map([
    [entries[0]!.binary, metadata('hash', now + 16_000, 256)],
    [entries[1]!.binary, metadata('hash', null, 100)],
    [entries[2]!.binary, metadata('hash', now, 100)],
    [entries[3]!.binary, { ...metadata('hash', now + 15_000, 100), exists: false }],
    [entries[4]!.binary, metadata('string', now + 120_000, 4096)],
  ]);
  const sizes = new Set(cache.keys());
  const apply = (filters: KeyFilters) => filterKeys(entries, 'redis', filters, cache, sizes, now);
  expect(apply({ name: '\\xff' })).toEqual([entries[0]]);
  expect(apply({ name: 'PREFIX', type: 'hash', ttl: { mode: 'less', value: 1, unit: 'min' },
    size: { mode: 'less', value: 1, unit: 'KiB' } })).toEqual([entries[0]]);
  expect(apply({ ttl: { mode: 'persistent' } })).toEqual([entries[1]]);
  expect(apply({ ttl: { mode: 'more', value: 1, unit: 'min' }, size: { mode: 'more', value: 1, unit: 'KiB' } }))
    .toEqual([entries[4]]);
  expect(apply({ size: { mode: 'less', value: 256, unit: 'B' } })).toEqual([entries[1]]);
  expect(apply({ type: 'hash' })).toEqual([entries[0], entries[1]]);
  expect(apply({})).toBe(entries);
});

it('filters opaque Hazelcast keys by shown hex and by known serialized key type', () => {
  const entry = { binary: '\\xff', keyType: 'Raw bytes (type 4)' };
  expect(filterKeys([entry], 'hazelcast', { name: '0x5c', type: entry.keyType }, new Map(), new Set(), 0)).toEqual([entry]);
  expect(detailRequirement('hazelcast', { type: entry.keyType })).toBe(0);
  expect(detailRequirement('memcached', { size: { mode: 'less', value: 1, unit: 'KiB' } })).toBe(0);
  expect(detailRequirement('redis', { name: 'prefix' })).toBe(0);
  expect(detailRequirement('redis', {}, { column: 'size', direction: 'ascending' })).toBe(2);
  expect(detailRequirement('redis', { type: 'hash' })).toBe(1);
});

it('sorts and filters sizes by exact bytes even when their labels round alike', () => {
  const larger = { binary: 'larger', snapshot: metadata('item', null, 3628) };
  const smaller = { binary: 'smaller', snapshot: metadata('item', null, 3590) };
  const entries = [larger, smaller];
  const cache = new Map<string, KeyMetadata>();
  expect(sortKeys(entries, 'memcached', { column: 'size', direction: 'ascending' }, cache)).toEqual([smaller, larger]);
  expect(filterKeys(entries, 'memcached', { size: { mode: 'more', value: 3600, unit: 'B' } }, cache, new Set(), 0))
    .toEqual([larger]);
});
