import { expect, it } from 'vitest';
import { parseValueJson, valueJsonText } from '../../../src/renderer/components/Keys/value-json.js';
import { collectionTable, decodeValueBytes, hexValue, jsonTable, projectValues } from '../../../src/renderer/components/Keys/value-table.js';

it('keeps binary exact, rejects invalid UTF-8 and retains a valid BOM', () => {
  const decoded = decodeValueBytes('AMP/KCE=');
  expect([...decoded.bytes]).toEqual([0x00, 0xc3, 0xff, 0x28, 0x21]);
  expect(decoded.text).toBeUndefined();
  expect(hexValue(decoded.bytes)).toBe('00000000 00 c3 ff 28 21');
  expect(decodeValueBytes('77u/YQ==').text).toBe('\uFEFFa');
});

it('formats JSON without changing numeric tokens, order, duplicate fields, or escapes', () => {
  const source = '{"10":90071992547409931,"2":0.100000000000000000001,"2":-0.0E+02,"a":["\\u0062",false]}';
  const ast = parseValueJson(source)!;
  expect(valueJsonText(source, ast)).toBe([
    '{', '  "10": 90071992547409931,', '  "2": 0.100000000000000000001,',
    '  "2": -0.0E+02,', '  "a": [', '    "\\u0062",', '    false', '  ]', '}',
  ].join('\n'));
  const table = jsonTable(source, ast)!;
  expect(table.rows.map((row) => row.columns.get('0'))).toEqual(['10', '2', '2', 'a']);
  expect(table.rows[2]!.details()).toContain('-0.0E+02');
  for (const invalid of ['[1,]', '{"b":}', '012', 'true false', '"\\q"', '"a\n"']) {
    expect(parseValueJson(invalid)).toBeUndefined();
  }
});

it('unions ordered array columns, separates duplicate fields and preserves nested item text', () => {
  const source = '[{"z":1,"z":9007199254740993},{"a":2,"z":{"n":0.0000000000000000001}},{}]';
  const table = jsonTable(source, parseValueJson(source)!)!;
  expect(table.columns.map((column) => column.title)).toEqual(['z', 'z (2)', 'a']);
  expect([...table.rows[0]!.columns.values()]).toEqual(['1', '9007199254740993']);
  expect(table.rows[1]!.details()).toContain('0.0000000000000000001');
  expect(table.rows[2]!.details()).toBe('{}');
});

it('builds full collection rows and filters and sorts numeric columns', () => {
  const table = collectionTable('zset', [
    [{ kind: 'bytes', value: 'eA==' }, { kind: 'text', value: '10' }],
    [{ kind: 'bytes', value: '/w==' }, { kind: 'text', value: '2' }],
    [{ kind: 'bytes', value: 'eg==' }, { kind: 'text', value: '-inf' }],
  ])!;
  const filtered = projectValues(table, new Map([['1', { mode: 'less', text: '11' }]]), { column: '1', direction: 'ascending' });
  expect(filtered.map((row) => row.id)).toEqual(['2', '1', '0']);
  expect(filtered[1]!.details()).toBe('Member\nHex\n00000000 ff\n\nScore\n2');
  const duplicate = collectionTable('stream', [[{ kind: 'bytes', value: 'MS0w' }, { kind: 'fields', value: [['eA==', 'MQ=='], ['eA==', 'Mg==']] }]])!;
  expect(duplicate.rows[0]!.details()).toContain('Field\nx\nValue\n1\n\nField\nx\nValue\n2');
});

it('keeps text, null, empty and missing values distinguishable and filters exact decimal tokens', () => {
  const source = '[{"n":9007199254740992},{"n":9007199254740993},{"n":"9007199254740993"},{"n":null},{"n":"null"},{"n":""},{}]';
  const table = jsonTable(source, parseValueJson(source)!)!;
  const [column] = table.columns;
  const id = column!.id;
  expect(table.rows.map((row) => [row.columns.get(id), row.cellKind?.(id)])).toEqual([
    ['9007199254740992', 'number'], ['9007199254740993', 'number'], ['9007199254740993', 'text'],
    ['null', 'null'], ['null', 'text'], ['', 'text'], [undefined, undefined],
  ]);
  expect(projectValues(table, new Map([[id, { mode: 'more', text: '9007199254740992' }]])).map((row) => row.id)).toEqual(['1']);
  expect(projectValues(table, new Map([[id, { mode: 'between', text: '9007199254740993', end: '9.007199254740993e15' }]])).map((row) => row.id)).toEqual(['1']);
  expect(projectValues(table, new Map([[id, { mode: 'equals', text: '' }]])).map((row) => row.id)).toEqual(['5']);
  expect(projectValues(table, new Map([[id, { mode: 'starts', text: 'NULL' }]])).map((row) => row.id)).toEqual(['3', '4']);
  expect(projectValues(table, new Map([[id, { mode: 'ends', text: '993' }]])).map((row) => row.id)).toEqual(['1', '2']);
});
