import type { EditableKind, EncodedValue, KeyScope, KeyTtl, ValueCell } from '../../../shared/domain/index.js';
import { JSON_KEY_TYPE, VALUE_MAX_BYTES } from '../../../shared/domain/index.js';
import { decodeValueBytes } from './value-table.js';
import { parseValueJson, valueJsonText } from './value-json.js';

export const emptyValue: EncodedValue = { format: 'text', text: '' };
export const redisKinds = ['string', 'hash', 'list', 'set', 'zset', 'stream'] as const;
export const hazelcastKinds = ['string', 'byte', 'short', 'integer', 'long', 'float', 'double', 'biginteger', 'bigdecimal', 'boolean', 'json'] as const;

export function createKinds(scope: KeyScope['kind'], json: boolean): readonly EditableKind[] {
  if (scope === 'memcached') return ['item'];
  return scope === 'hazelcast' ? hazelcastKinds : json ? [...redisKinds, 'json'] : redisKinds;
}

export function editableKind(scope: KeyScope, kind?: string): EditableKind | undefined {
  if (scope.kind === 'redis' && kind === JSON_KEY_TYPE) return 'json';
  const candidate = kind?.toLowerCase();
  const kinds: readonly string[] = scope.kind === 'redis' ? redisKinds : scope.kind === 'hazelcast' ? hazelcastKinds : ['item'];
  return candidate && kinds.includes(candidate) ? candidate as EditableKind : undefined;
}

export function initialValue(cell?: ValueCell): EncodedValue {
  if (cell?.kind !== 'bytes') return textValue(cell?.kind === 'text' ? cell.value : '');
  const { bytes, text } = decodeValueBytes(cell.value);
  // Textareas normalize carriage returns. Edit these bytes in hex to retain
  // their precise line endings, including mixed CRLF and LF.
  if (text !== undefined) {
    const value = textValue(text);
    if (value.format === 'json' || !text.includes('\r')) return value;
  }
  const lines: string[] = [];
  for (let index = 0; index < bytes.length; index += 16) {
    lines.push(Array.from(bytes.subarray(index, index + 16), (byte) => byte.toString(16).padStart(2, '0')).join(' '));
  }
  return { format: 'hex', text: lines.join('\n') };
}

export function textValue(text: string, json = true): EncodedValue {
  return { format: json && parseValueJson(text) ? 'json' : 'text', text };
}

export function formatDraft(value: EncodedValue): EncodedValue {
  if (value.format !== 'json') return value;
  const json = parseValueJson(value.text);
  const formatted = json && valueJsonText(value.text, json);
  return { ...value, text: formatted ?? value.text.replace(/\r\n?/g, '\n') };
}

export function savedDraft(original: EncodedValue, opened: EncodedValue, draft: EncodedValue): EncodedValue {
  return draft.format === opened.format && draft.text === opened.text ? original : draft;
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

export function validStreamId(value: string) {
  const parts = /^(\d{1,20})(?:-(\d{1,20}))?$/.exec(value);
  if (!parts) return false;
  const [ms, seq] = [BigInt(parts[1]!), BigInt(parts[2] ?? 0)];
  return ms < 2n ** 64n && seq < 2n ** 64n && (ms > 0n || seq > 0n);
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

export const expiryUnits = { days: 86_400_000, hours: 3_600_000, minutes: 60_000, seconds: 1000, milliseconds: 1 };
export type ExpiryUnit = keyof typeof expiryUnits;
export const ttlUnits = (scope: KeyScope['kind']) => (Object.keys(expiryUnits) as ExpiryUnit[])
  .filter((unit) => scope !== 'memcached' || unit !== 'milliseconds');

export function initialExpiry(scope: KeyScope['kind'], ttl?: KeyTtl, now = Date.now()) {
  const step = scope === 'memcached' ? 1000 : 1;
  const milliseconds = ttl && 'millis' in ttl ? BigInt(ttl.millis) - BigInt(now) : 0n;
  const remaining = milliseconds > 0n ? (milliseconds + BigInt(step - 1)) / BigInt(step) * BigInt(step) : 0n;
  const unit = remaining > 0n
    ? ttlUnits(scope).find((unit) => unit !== 'milliseconds' && remaining % BigInt(expiryUnits[unit]) === 0n)
      ?? (remaining < 1000n ? 'milliseconds' : 'seconds')
    : 'seconds';
  const whole = remaining / BigInt(expiryUnits[unit]);
  const fraction = unit === 'seconds' ? String(remaining % 1000n).padStart(3, '0').replace(/0+$/, '') : '';
  const amount = remaining > 0n ? `${whole}${fraction ? `.${fraction}` : ''}` : '';
  return { unit, amount, persist: ttl?.state === 'persistent' || !ttl };
}

export function ttlDuration(amount: string, unit: ExpiryUnit, scope: KeyScope['kind']) {
  if (!/^\d{1,16}(?:\.\d{1,9})?$/.test(amount) || !ttlUnits(scope).includes(unit)) return undefined;
  const [whole, fraction = ''] = amount.split('.');
  const decimals = 10n ** BigInt(fraction.length);
  const scaled = BigInt(whole + fraction) * BigInt(expiryUnits[unit]);
  const step = decimals * (scope === 'memcached' ? 1000n : 1n);
  if (scaled % step !== 0n) return undefined;
  const ttl = String(scaled / step);
  return validTtl(ttl, scope) ? ttl : undefined;
}

export function ttlNote(scope: KeyScope['kind']) {
  if (scope === 'memcached') return 'Memcached uses whole seconds. CacheG converts durations over 30 days to a server date.';
  if (scope === 'hazelcast') return 'Hazelcast maps can have a default expiry and a separate idle limit. Removing TTL still leaves the map’s idle policy in effect.';
  return 'The server sets expiry in milliseconds.';
}

export { keyTypeLabels as kindNames } from './value-kinds.js';
