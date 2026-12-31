import { JSON_KEY_TYPE } from '../../../shared/domain/index.js';
import type { JsonNode } from './value-json.js';

export type CellKind = 'text' | 'number' | 'boolean' | 'null' | 'date' | 'binary' | 'field' | 'json' | 'muted';

export function textCellKind(text: string): 'text' | 'date' {
  // JSON and cache strings have no date type. Recognize explicit ISO dates
  // for display while retaining string semantics for filters and writes.
  const date = /^(\d{4}-\d\d-\d\d)(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))?$/.exec(text);
  if (!date || !Number.isFinite(Date.parse(text))) return 'text';
  const day = Date.parse(date[1]!);
  return Number.isFinite(day) && new Date(day).toISOString().startsWith(date[1]!) ? 'date' : 'text';
}

export function jsonCellKind(source: string, node: JsonNode): 'text' | 'number' | 'boolean' | 'null' | 'json' {
  if (node.kind !== 'scalar') return 'json';
  const first = source[node.start];
  if (first === '"') return 'text';
  if (first === 'n') return 'null';
  return first === 't' || first === 'f' ? 'boolean' : 'number';
}

export const keyTypeLabels = {
  string: 'String', hash: 'Hash', list: 'List', set: 'Set', zset: 'Sorted set',
  stream: 'Stream', vectorset: 'Vector set', item: 'Item',
  byte: 'Byte', short: 'Short', integer: 'Integer', long: 'Long', float: 'Float', double: 'Double',
  biginteger: 'BigInteger', bigdecimal: 'BigDecimal', boolean: 'Boolean', json: 'JSON',
} as const;

export function keyTypeKind(type: string) {
  const lower = type === JSON_KEY_TYPE ? 'json' : type.toLowerCase();
  return Object.hasOwn(keyTypeLabels, lower) ? lower as keyof typeof keyTypeLabels : 'other';
}
