import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { colouredLineLength, hasUncolouredLine, jsonColours, jsonColourLength, tokenizeJson } from '../../../src/renderer/components/Keys/json-syntax.js';
import { parseValueJson } from '../../../src/renderer/components/Keys/value-json.js';
import { collectionTable, jsonTable } from '../../../src/renderer/components/Keys/value-table.js';
import { keyTypeKind, keyTypeLabels, textCellKind } from '../../../src/renderer/components/Keys/value-kinds.js';
import { ttlUrgency } from '../../../src/renderer/components/Keys/key-ttl.js';

it('colours literals, property names and escapes without changing any source characters', () => {
  const source = String.raw`{ "a\u0062": "quote: \"\\", "n": -900719925474099312345.70E+300, "b": true, "e": false, "z": null }` + '\r\n';
  const tokens = tokenizeJson(source)!;
  expect(tokens.map((token) => token.text).join('')).toBe(source);
  expect(tokens.filter((token) => token.kind === 'escape').map((token) => token.text)).toEqual(['\\u0062', '\\"', '\\\\']);
  expect(tokens).toContainEqual({ kind: 'property', text: '"a' });
  expect(tokens).toContainEqual({ kind: 'string', text: '"quote: ' });
  expect(tokens).toContainEqual({ kind: 'number', text: '-900719925474099312345.70E+300' });
  expect(tokens).toContainEqual({ kind: 'boolean', text: 'true' });
  expect(tokens).toContainEqual({ kind: 'boolean', text: 'false' });
  expect(tokens).toContainEqual({ kind: 'null', text: 'null' });
  expect(tokens).toContainEqual({ kind: 'operator', text: ':' });
  expect(tokens).toContainEqual({ kind: 'delimiter', text: ',' });
});

it('keeps broken and clipped JSON and bounds both input and dense output', () => {
  for (const source of ['{"key": [tru', '["unterminated\\u12', '"last\\', '💾 [1.e+ ??', '[0,]']) {
    expect(tokenizeJson(source)?.map((token) => token.text).join('')).toBe(source);
  }
  expect(tokenizeJson('"last\\')?.at(-1)).toEqual({ kind: 'escape', text: '\\' });
  const huge = '9'.repeat(jsonColourLength);
  expect(jsonColours(huge)).toEqual([{ kind: 'number', text: huge }]);
  expect(jsonColours(huge + '9')).toBeUndefined();
  expect(jsonColours('[' + '0,'.repeat(2_100) + '0]')).toBeUndefined();
  const line = 'x'.repeat(colouredLineLength - 1) + '\n';
  expect(hasUncolouredLine(line + line)).toBe(false);
  expect(hasUncolouredLine(line + 'x' + line)).toBe(true);
});

it('distinguishes table kinds, ISO date strings, null, empty strings and missing fields', () => {
  const source = '[{"s":"","n":123456789012345678901,"b":true,"nil":null,"d":"2026-12-31T10:20:30Z","j":{"x":[0]}},{}]';
  const data = jsonTable(source, parseValueJson(source)!)!;
  const [row, empty] = data.rows;
  expect(data.columns.map((column) => row?.cellKind?.(column.id))).toEqual(['text', 'number', 'boolean', 'null', 'date', 'json']);
  expect([...row!.columns.values()]).toEqual(['', '123456789012345678901', 'true', 'null', '2026-12-31T10:20:30Z', '{"x":[0]}']);
  expect(empty?.columns.size).toBe(0);
  expect(textCellKind('2026-02-30')).toBe('text');
  expect(textCellKind('2026-02-28')).toBe('date');
  const hash = collectionTable('hash', [[{ kind: 'bytes', value: btoa('field') }, { kind: 'bytes', value: btoa('\0') }]])!;
  expect(hash.rows[0]?.cellKind?.('0')).toBe('field');
  expect(hash.rows[0]?.cellKind?.('1')).toBe('binary');
  expect(hash.rows[0]?.columns.get('1')).toBe('Hex 00');
  const list = collectionTable('list', [[{ kind: 'text', value: '0' }, { kind: 'bytes', value: btoa('{"a":1}') }]]);
  expect(list?.rows[0]?.cellKind?.('1')).toBe('json');
  expect(keyTypeKind('STRING')).toBe('string');
  expect(keyTypeKind('BigInteger')).toBe('biginteger');
  expect(keyTypeKind('Raw bytes (type 14)')).toBe('other');
  expect(ttlUrgency({ state: 'estimatedAt', millis: 60_001 }, 0)).toBeUndefined();
  expect(ttlUrgency({ state: 'expiresAt', millis: 60_000 }, 0)).toBe('soon');
  expect(ttlUrgency({ state: 'expiresAt', millis: 60_000 }, 60_000)).toBe('expired');
});

const css = readFileSync(new URL('../../../src/renderer/global.css', import.meta.url), 'utf8');
function luminance(hex: string) {
  const [r, g, b] = hex.match(/../g)!.map((pair) => parseInt(pair, 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function ratio(a: string, b: string) {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0]! + 0.05) / (values[1]! + 0.05);
}

it('meets 4.5:1 across both palettes and all normal, selected and hover surfaces', () => {
  for (const [theme, pattern] of [
    ['dark', /:root\s*\{([^}]+)/],
    ['light', /:root\[data-theme='light'\]\s*\{([^}]+)/],
  ] as const) {
    const tokens = Object.fromEntries([...css.match(pattern)![1]!.matchAll(/--color-([\w-]+): #([0-9a-f]{3,6});/g)]
      .map(([, name, hex]) => [name!, hex!.length === 6 ? hex! : [...hex!].map((character) => character.repeat(2)).join('')]));
    const kinds = [...Object.keys(keyTypeLabels), 'other'].map((kind) => tokens['type-' + kind]);
    expect(kinds.every(Boolean)).toBe(true);
    expect(new Set(kinds).size).toBe(kinds.length);
    const coloured = Object.keys(tokens).filter((token) => /^(syntax|data|icon|server|type)-/.test(token));
    for (const name of [...coloured, 'text', 'text-muted', 'text-faint', 'accent-text']) {
      for (const surface of ['app', 'panel', 'panel-raised', 'input', 'input-soft', 'selected']) {
        expect(ratio(tokens[name]!, tokens[surface]!), `${theme}: ${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});
