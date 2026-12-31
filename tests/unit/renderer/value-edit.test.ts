import { expect, it } from 'vitest';
import { checkValue, createKinds, initialValue, validStreamId, validTtl } from '../../../src/renderer/components/Keys/value-edit.js';

it('validates original JSON and preserves binary and carriage return bytes in the editor', () => {
  expect(checkValue({ format: 'json', text: '{ "x": 9007199254740993, "x": 2 }' })).toBe('');
  expect(checkValue({ format: 'json', text: '{ "x": }' })).toMatch(/valid JSON/);
  expect(checkValue({ format: 'hex', text: '00\tff 0\n' })).toMatch(/pairs/);
  expect(checkValue({ format: 'hex', text: '00 ff' }, 1)).toMatch(/limit/);
  expect(checkValue({ format: 'text', text: '\uD800' })).toMatch(/Unicode/);
  expect(initialValue({ kind: 'bytes', value: 'YQ0KYg==' })).toEqual({ format: 'hex', text: '61 0d 0a 62' });
  expect(initialValue({ kind: 'bytes', value: 'AP8=' })).toEqual({ format: 'hex', text: '00 ff' });
});

it('requires an explicit removal or a bounded positive whole TTL', () => {
  expect(validTtl('persist', 'memcached')).toBe(true);
  expect(validTtl('2592001', 'memcached')).toBe(true);
  for (const bad of ['', '0', '-1', '1.5', '1e3', ' 120', '4294967296']) expect(validTtl(bad, 'memcached')).toBe(false);
  expect(validTtl('200000000000000', 'redis')).toBe(true);
  expect(validTtl('200000000000001', 'hazelcast')).toBe(false);
});

it('offers only the types a server can store', () => {
  expect(createKinds('redis', false)).toEqual(['string', 'hash', 'list', 'set', 'zset', 'stream']);
  expect(createKinds('redis', true)).toContain('json');
  expect(createKinds('memcached', true)).toEqual(['item']);
});

it('accepts 64-bit stream IDs and refuses zero and overflow', () => {
  for (const id of ['1', '0-1', '1767225600000-0', '18446744073709551615-18446744073709551615']) expect(validStreamId(id)).toBe(true);
  for (const id of ['', '*', '0', '0-0', '-1', '1-', '1-*', '18446744073709551616', '1-2-3']) expect(validStreamId(id)).toBe(false);
});
