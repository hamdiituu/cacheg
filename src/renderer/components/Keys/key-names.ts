import type { KeyName } from '../../../shared/domain/index.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function keyBytes(name: string): string {
  const bytes = new TextEncoder().encode(name);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function quotedName(text: string): string {
  const escaped = text.replace(/[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}"\\]/gu, (char) => {
    if (char === '"' || char === '\\') return '\\' + char;
    if (char === ' ') return char;
    const point = char.codePointAt(0)!;
    return point <= 127 ? '\\x' + hexByte(point) : '\\u{' + point.toString(16) + '}';
  });
  return '"' + escaped + '"';
}

export function byteName(binary: string): string {
  try {
    return quotedName(decoder.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
  } catch {
    let escaped = '"';
    for (const char of binary) {
      const byte = char.charCodeAt(0);
      escaped += byte < 32 || byte > 126 ? '\\x' + hexByte(byte) : char === '"' || char === '\\' ? '\\' + char : char;
    }
    return escaped + '"';
  }
}

function hexByte(value: number): string {
  return value.toString(16).padStart(2, '0');
}

export function hexName(binary: string): string {
  return '0x' + Array.from(binary, (char) => hexByte(char.charCodeAt(0))).join('');
}

export interface KeyEntry {
  key: KeyName;
  binary: string;
}

export type KeyRow =
  | { id: string; depth: number; group: string; offset: number }
  | { id: string; depth: number; entry: KeyEntry; offset: number };

export function compareEntries(a: KeyEntry, b: KeyEntry): number {
  return a.binary < b.binary ? -1 : a.binary > b.binary ? 1 : 0;
}

/** Traverse visible prefixes only. Each prefix occupies a contiguous range in byte order. */
export function keyRows(entries: KeyEntry[], grouped: boolean, expanded: ReadonlySet<string>): KeyRow[] {
  const rows: KeyRow[] = [];
  const stack = [{ index: 0, end: entries.length, offset: 0, depth: 0 }];
  while (stack.length > 0) {
    const range = stack.at(-1)!;
    if (range.index >= range.end) {
      stack.pop();
      continue;
    }
    const entry = entries[range.index]!;
    const delimiter = grouped ? entry.binary.indexOf(':', range.offset) : -1;
    if (delimiter < 0) {
      rows.push({ id: 'key:' + entry.key.bytes, depth: range.depth, entry, offset: range.offset });
      range.index++;
      continue;
    }

    let group = entry.binary.slice(0, delimiter + 1);
    // ':' is immediately before ';' in byte order.
    const end = lowerBound(entries, range.index + 1, range.end, group.slice(0, -1) + ';');
    const last = entries[end - 1]!.binary;
    // Collapse a chain of folders with no siblings into one expandable path.
    let lastDelimiter = delimiter;
    for (let i = delimiter + 1; i < last.length && last[i] === entry.binary[i]; i++) {
      if (last[i] === ':') lastDelimiter = i;
    }
    if (lastDelimiter !== delimiter) group = entry.binary.slice(0, lastDelimiter + 1);
    const id = 'group:' + group;
    rows.push({ id, group, depth: range.depth, offset: range.offset });
    if (expanded.has(id)) stack.push({ index: range.index, end, offset: group.length, depth: range.depth + 1 });
    range.index = end;
  }
  return rows;
}

function lowerBound(entries: KeyEntry[], start: number, end: number, name: string): number {
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (entries[middle]!.binary < name) start = middle + 1;
    else end = middle;
  }
  return start;
}

export function displayName(entry: KeyEntry, offset = 0, preview = false): string {
  const { binary, key } = entry;
  const name = key.label ?? binary.slice(offset);
  const truncated = preview && name.length > 160;
  const text = truncated ? name.slice(0, 160) : name;
  const displayed = key.label !== undefined ? quotedName(text) : key.keyType ? hexName(text) : byteName(text);
  return displayed + (truncated ? '…' : '');
}
