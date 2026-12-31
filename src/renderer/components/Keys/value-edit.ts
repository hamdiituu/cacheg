import type { EditableKind, EncodedValue, KeyScope, ValueCell } from '../../../shared/domain/index.js';
import { VALUE_MAX_BYTES } from '../../../shared/domain/index.js';
import { decodeValueBytes } from './value-table.js';
import { parseValueJson } from './value-json.js';

export const redisKinds = ['string', 'hash', 'list', 'set', 'zset'] as const;
export const hazelcastKinds = ['string', 'byte', 'short', 'integer', 'long', 'float', 'double', 'biginteger', 'bigdecimal', 'boolean', 'json'] as const;

export function editableKind(scope: KeyScope, kind?: string): EditableKind | undefined {
  const candidate = kind?.toLowerCase();
  const kinds: readonly string[] = scope.kind === 'redis' ? redisKinds : scope.kind === 'hazelcast' ? hazelcastKinds : ['item'];
  return candidate && kinds.includes(candidate) ? candidate as EditableKind : undefined;
}

export function initialValue(cell?: ValueCell): EncodedValue {
  if (cell?.kind === 'text') return { format: 'text', text: cell.value };
  if (cell?.kind !== 'bytes') return { format: 'text', text: '' };
  const { bytes, text } = decodeValueBytes(cell.value);
  // Textareas normalize carriage returns. Edit these bytes in hex to retain
  // their precise line endings, including mixed CRLF and LF.
  if (text !== undefined && !text.includes('\r')) return { format: 'text', text };
  const lines: string[] = [];
  for (let index = 0; index < bytes.length; index += 16) {
    lines.push(Array.from(bytes.subarray(index, index + 16), (byte) => byte.toString(16).padStart(2, '0')).join(' '));
  }
  return { format: 'hex', text: lines.join('\n') };
}

export function checkValue(value: EncodedValue, maxBytes = VALUE_MAX_BYTES): string {
  if (value.format === 'hex') {
    const hex = value.text.replace(/[\t\n\v\f\r ]/g, '');
    if (hex.length % 2 || /[^a-f0-9]/i.test(hex)) return 'Enter hexadecimal bytes in pairs.';
    return hex.length / 2 > maxBytes ? 'The value exceeds the edit limit.' : '';
  }
  // An unpaired surrogate would silently become a replacement character in UTF-8.
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value.text)) {
    return 'Enter valid Unicode text.';
  }
  if (new TextEncoder().encode(value.text).length > maxBytes) return 'The value exceeds the edit limit.';
  return value.format === 'json' && !parseValueJson(value.text) ? 'Enter valid JSON.' : '';
}

const integer = /^[+-]?[0-9]+$/;
const decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const integerLimits = { byte: 128n, short: 32768n, integer: 2147483648n, long: 9223372036854775808n };

export function validScore(value: string) {
  return ['inf', '+inf', '-inf'].includes(value) || (decimal.test(value) && Number.isFinite(Number(value)));
}

export function validHazelcastValue(kind: EditableKind, value: string) {
  if (kind === 'boolean') return value === 'true' || value === 'false';
  if (kind === 'string' || kind === 'json') return true;
  if (kind === 'byte' || kind === 'short' || kind === 'integer' || kind === 'long') {
    if (value.length > 32 || !integer.test(value)) return false;
    const parsed = BigInt(value);
    const limit = integerLimits[kind];
    return parsed >= -limit && parsed < limit;
  }
  if (kind === 'biginteger') return value.length <= 9866 && integer.test(value);
  if (kind === 'bigdecimal') return value.length <= 9900 && decimal.test(value);
  if (['NaN', 'inf', '-inf', 'Infinity', '-Infinity'].includes(value)) return true;
  const parsed = Number(value);
  return decimal.test(value) && Number.isFinite(kind === 'float' ? Math.fround(parsed) : parsed);
}

export function validTtl(value: string, scope: KeyScope['kind']) {
  if (value === 'persist') return true;
  if (!/^[0-9]{1,16}$/.test(value)) return false;
  const limit = scope === 'memcached' ? 4_294_967_295n : 200_000_000_000_000n;
  return BigInt(value) > 0n && BigInt(value) <= limit;
}

export function ttlNote(scope: KeyScope['kind']) {
  if (scope === 'memcached') return 'Memcached uses whole seconds. CacheG converts durations over 30 days to a server date.';
  if (scope === 'hazelcast') return 'Hazelcast maps can have a default expiry and a separate idle limit. Removing TTL still leaves the map’s idle policy in effect.';
  return 'The server sets expiry in milliseconds.';
}

export const kindNames: Record<EditableKind, string> = {
  string: 'String', hash: 'Hash', list: 'List', set: 'Set', zset: 'Sorted set', item: 'Item',
  byte: 'Byte', short: 'Short', integer: 'Integer', long: 'Long', float: 'Float', double: 'Double',
  biginteger: 'BigInteger', bigdecimal: 'BigDecimal', boolean: 'Boolean', json: 'JSON',
};
