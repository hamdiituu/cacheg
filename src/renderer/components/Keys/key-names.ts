import type { KeyName } from '../../../shared/domain/index.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function keyBytes(name: string): string {
  const bytes = new TextEncoder().encode(name);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const confusing = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}"'\\]|[^\S ]/u;
const escapedCharacters = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}"\\]|[^\S ]/gu;

function textName(text: string): string {
  if (text && text === text.trim() && !confusing.test(text)) return text;
  const escaped = text.replace(escapedCharacters, (char) => {
    if (char === '"' || char === '\\') return '\\' + char;
    const point = char.codePointAt(0)!;
    return point <= 127 ? '\\x' + hexByte(point) : '\\u{' + point.toString(16) + '}';
  });
  return '"' + escaped + '"';
}

export function byteName(binary: string): string {
  if (/^[\x00-\x7f]*$/.test(binary)) return textName(binary);
  try {
    return textName(decoder.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))));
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

export interface KeyEntry extends Omit<KeyName, 'bytes'> {
  binary: string;
}

export interface KeyGroupRow {
  id: string;
  depth: number;
  group: string;
  offset: number;
  count: number;
  parent: number;
}

export type KeyRow = KeyGroupRow | { id: string; depth: number; entry: KeyEntry; offset: number; parent: number };

export function toggleKeyGroup(expanded: Set<string>, row: KeyGroupRow): Set<string> {
  const next = new Set(expanded);
  const open = !next.has(row.id);
  // Remember the prefixes hidden by a compact path, so a newly loaded sibling
  // cannot hide a branch the user has already opened.
  for (let i = row.offset; i < row.group.length; i++) {
    if (row.group[i] !== ':') continue;
    const prefix = 'group:' + row.group.slice(0, i + 1);
    if (open) next.add(prefix);
    else next.delete(prefix);
  }
  return next;
}

export function compareEntries(a: KeyEntry, b: KeyEntry): number {
  return a.binary < b.binary ? -1 : a.binary > b.binary ? 1 : 0;
}

export function mergeEntries(previous: KeyEntry[], incoming: KeyEntry[], grouped: boolean): KeyEntry[] {
  if (!grouped) return previous.concat(incoming);
  incoming.sort(compareEntries);
  const result = new Array<KeyEntry>(previous.length + incoming.length);
  let left = 0;
  let right = 0;
  while (left < previous.length && right < incoming.length) {
    const index = left + right;
    result[index] = compareEntries(previous[left]!, incoming[right]!) <= 0 ? previous[left++]! : incoming[right++]!;
  }
  while (left < previous.length) result[left + right] = previous[left++]!;
  while (right < incoming.length) result[left + right] = incoming[right++]!;
  return result;
}

type Span = { top: number; size: number; position: number } & (
  { group: KeyGroupRow } | { index: number; offset: number; depth: number; parent: number }
);

/** Store contiguous leaf ranges. Materialize key rows only for the viewport. */
export function keyRows(entries: KeyEntry[], grouped: boolean, expanded: ReadonlySet<string>, expandAll = false) {
  const spans: Span[] = [];
  let length = 0;
  const sizeByParent = new Map<number, number>();
  const stack = [{ index: 0, end: entries.length, offset: 0, depth: 0, parent: -1, children: 0 }];
  while (stack.length > 0) {
    const range = stack.at(-1)!;
    if (range.index >= range.end) {
      sizeByParent.set(range.parent, range.children);
      stack.pop();
      continue;
    }
    const entry = entries[range.index]!;
    const delimiter = grouped ? entry.binary.indexOf(':', range.offset) : -1;
    if (delimiter < 0) {
      const index = range.index++;
      if (!grouped) range.index = range.end;
      else while (range.index < range.end && entries[range.index]!.binary.indexOf(':', range.offset) < 0) range.index++;
      const size = range.index - index;
      spans.push({ top: length, size, position: range.children + 1, index, offset: range.offset, depth: range.depth, parent: range.parent });
      range.children += size;
      length += size;
      continue;
    }

    let group = entry.binary.slice(0, delimiter + 1);
    // ':' is immediately before ';' in byte order.
    const end = lowerBound(entries, range.index + 1, range.end, group.slice(0, -1) + ';');
    const last = entries[end - 1]!.binary;
    let lastDelimiter = delimiter;
    for (let i = delimiter + 1; i < last.length && last[i] === entry.binary[i]; i++) {
      if (last[i] === ':') lastDelimiter = i;
    }
    if (lastDelimiter !== delimiter) group = entry.binary.slice(0, lastDelimiter + 1);
    const id = 'group:' + group;
    const top = length++;
    spans.push({ top, size: 1, position: ++range.children, group: {
      id, group, depth: range.depth, offset: range.offset, count: end - range.index, parent: range.parent,
    } });
    if (expandAll || expanded.has(id)) stack.push({ index: range.index, end, offset: group.length, depth: range.depth + 1, parent: top, children: 0 });
    range.index = end;
  }

  function at(index: number): (KeyRow & { position: number; setSize: number }) | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= length) return;
    let start = 0;
    let end = spans.length;
    while (start < end) {
      const middle = (start + end) >>> 1;
      const span = spans[middle]!;
      if (index < span.top) end = middle;
      else if (index >= span.top + span.size) start = middle + 1;
      else {
        if ('group' in span) return { ...span.group, position: span.position, setSize: sizeByParent.get(span.group.parent)! };
        const entry = entries[span.index + index - span.top];
        if (!entry) return;
        return { id: 'key:' + entry.binary, depth: span.depth, entry, offset: span.offset, parent: span.parent, position: span.position + index - span.top, setSize: sizeByParent.get(span.parent)! };
      }
    }
  }

  return {
    length,
    rootSize: sizeByParent.get(-1) ?? 0,
    at,
    indexOf(row: KeyRow): number {
      const name = 'group' in row ? row.group : row.entry.binary;
      const index = 'entry' in row ? lowerBound(entries, 0, entries.length, name) : -1;
      let ancestor = -1;
      for (const span of spans) {
        if ('group' in span) {
          if (span.group.id === row.id) return span.top;
          if (name.startsWith(span.group.group)) ancestor = span.top;
        } else if (index >= span.index && index < span.index + span.size && entries[index]?.binary === name) {
          return span.top + index - span.index;
        }
      }
      return ancestor;
    },
    slice(start: number, end: number): KeyRow[] {
      const rows: KeyRow[] = [];
      for (let index = Math.max(0, Math.trunc(start)); index < Math.min(length, Math.trunc(end)); index++) {
        const row = at(index);
        if (row) rows.push(row);
      }
      return rows;
    },
  };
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
  const { binary, label, keyType } = entry;
  const name = label ?? binary.slice(offset);
  const truncated = preview && name.length > 160;
  let end = truncated ? 160 : name.length;
  if (truncated) {
    if (label !== undefined && /[\uDC00-\uDFFF]/.test(name[end]!)) end--;
    else if (label === undefined && !keyType) {
      while (end > 0 && (name.charCodeAt(end) & 0xc0) === 0x80) end--;
    }
  }
  const text = name.slice(0, end);
  const displayed = label !== undefined ? textName(text) : keyType ? hexName(text) : byteName(text);
  return displayed + (truncated ? '…' : '');
}
