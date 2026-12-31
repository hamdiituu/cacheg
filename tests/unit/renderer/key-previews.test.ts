import { expect, it } from 'vitest';
import type { KeyPreview } from '../../../src/shared/domain/index.js';
import { KeyPreviewCache, previewColumn, previewLabel, projectPreviews } from '../../../src/renderer/components/Keys/key-previews.js';
import { checkValue, formatDraft, initialExpiry, initialValue, savedDraft, ttlDuration, ttlUnits } from '../../../src/renderer/components/Keys/value-edit.js';

const single = (text: string, truncated = false): KeyPreview => ({
  status: 'single', value: { bytes: Buffer.from(text).toString('base64'), rawOnly: false, truncated },
});

it('discovers literal JSON fields in order and distinguishes unknown prefixes from missing fields', () => {
  const cache = new KeyPreviewCache();
  const column = '["rank",1]';
  cache.add('full', single('{"rank":9007199254740993,"rank":1,"__proto__":null}'), []);
  cache.add('cut', single('{"rank":99}', true), []);
  cache.add('empty', single('{}'), []);
  cache.add('large', { status: 'large' }, []);
  cache.add('nested', single(`{"rank":${'['.repeat(70)}0${']'.repeat(70)}}`), []);
  expect([...cache.fields.values()].map((field) => field.title)).toEqual(['rank', 'rank (occurrence 2)', '__proto__']);
  expect(['full', 'cut', 'empty', 'large', 'pending', 'nested'].map((id) => previewLabel(cache.records.get(id), column)))
    .toEqual(['9007199254740993', 'Unknown', 'Missing', 'Skipped: size limit', 'Pending', 'Unknown']);
  cache.delete('cut');
  expect(cache.counts.prefix).toBe(0);
});

it('filters and sorts exact decimals while leaving unknown and missing cells last', () => {
  const cache = new KeyPreviewCache();
  const column = '["rank",1]';
  for (const [key, value] of [
    ['a', '{"rank":9007199254740992}'], ['b', '{"rank":9007199254740993}'], ['c', '{"rank":"9007199254740993"}'],
    ['d', '{"rank":9.007199254740994e15}'], ['e', '{}'], ['f', '{"rank":""}'],
  ] as const) cache.add(key, single(value), []);
  const rows = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((binary) => ({ binary }));
  expect(projectPreviews(rows, cache, new Map([[column, { mode: 'more', text: '9007199254740992' }]]))
    .map(({ binary }) => binary)).toEqual(['b', 'd']);
  expect(projectPreviews(rows, cache, new Map([[column, { mode: 'between', text: '9007199254740993', end: '9.007199254740993e15' }]]))
    .map(({ binary }) => binary)).toEqual(['b']);
  expect(projectPreviews(rows, cache, new Map([[column, { mode: 'equals', text: '' }]]))
    .map(({ binary }) => binary)).toEqual(['f']);
  expect(projectPreviews(rows, cache, new Map([[column, { mode: 'starts', text: '9007' }]]))
    .map(({ binary }) => binary)).toEqual(['a', 'b', 'c']);
  expect(projectPreviews(rows, cache, new Map(), { column, direction: 'ascending' })
    .map(({ binary }) => binary)).toEqual(['a', 'b', 'd', 'f', 'c', 'e', 'g']);
});

it('opens JSON as a formatted draft with the original bytes for an untouched save', () => {
  const text = ' {\r\n "k": 90071992547409931, "k": "\\u0061" } ';
  const original = initialValue({ kind: 'bytes', value: Buffer.from(text).toString('base64') });
  const opened = formatDraft(original);
  expect(opened).toEqual({ format: 'json', text: '{\n  "k": 90071992547409931,\n  "k": "\\u0061"\n}' });
  expect(savedDraft(original, opened, { ...opened }).text).toBe(text);
  expect(checkValue({ format: 'json', text: '{"k":' })).toBe('Enter valid JSON.');
  expect(checkValue({ format: 'text', text: '{"k":' })).toBe('');
  expect(initialValue({ kind: 'bytes', value: 'YQ0KYg==' }).format).toBe('hex');
});

it('uses the current remaining TTL and converts accepted units exactly', () => {
  expect(initialExpiry('redis', { state: 'expiresAt', millis: 181_000 }, 1000))
    .toEqual({ unit: 'minutes', amount: '3', persist: false });
  expect(initialExpiry('memcached', { state: 'estimatedAt', millis: 42_500 }, 1000))
    .toEqual({ unit: 'seconds', amount: '42', persist: false });
  expect(ttlUnits('memcached')).not.toContain('milliseconds');
  expect(ttlDuration('0.5', 'days', 'redis')).toBe('43200000');
  expect(ttlDuration('1.005', 'seconds', 'hazelcast')).toBe('1005');
  expect(ttlDuration('1.005', 'seconds', 'memcached')).toBeUndefined();
  expect(ttlDuration('0.1', 'minutes', 'memcached')).toBe('6');
  expect(ttlDuration('36500000', 'days', 'redis')).toBeUndefined();
});

it('leaves a field cell blank when the checked key has no JSON object', () => {
  const cache = new KeyPreviewCache();
  const column = '["field",1]';
  for (const [key, text] of [['text', 'plain'], ['number', '123'], ['array', '[{"field":1}]'], ['null', 'null'], ['empty', '{"field":""}']]) {
    cache.add(key!, single(text!), []);
  }
  cache.add('collection', { status: 'collection', kind: 'list', rows: [[{ kind: 'text', value: 'row' }]] }, []);
  expect(['text', 'number', 'array', 'null', 'collection'].map((key) => previewLabel(cache.records.get(key), column)))
    .toEqual(['', '', '', '', '']);
  expect(previewLabel(cache.records.get('empty'), column)).toBe('Empty');
  expect(projectPreviews(['text', 'empty'].map((binary) => ({ binary })), cache, new Map([[column, { mode: 'equals', text: '' }]])))
    .toEqual([{ binary: 'empty' }]);
});

it('labels raw serializer bytes as hexadecimal even when the bytes are printable', () => {
  const cache = new KeyPreviewCache();
  cache.add('opaque', { status: 'single', value: { rawOnly: true, bytes: btoa('Ab'), truncated: false } }, []);
  expect(previewLabel(cache.records.get('opaque'), previewColumn)).toBe('Hex 41 62');
});
