import type { TableSort } from './DataTable.js';
import type { ValueFilter, ValueRow } from './value-table.js';

export interface ValueViewMemory {
  full?: boolean;
  rows: number;
  selection?: { id: string; identity: string };
  format?: 'text' | 'json' | 'hex';
  table: { sort?: TableSort<string>; filters?: Map<string, ValueFilter>; scroll: { top: number } };
  plain: { top: number };
}

export function newValueViewMemory(): ValueViewMemory {
  return { rows: 0, table: { scroll: { top: 0 } }, plain: { top: 0 } };
}

export function keepValueLoaded(visible: boolean, hasDraftOrWrite: boolean) {
  return visible || hasDraftOrWrite;
}

function selectionIdentity(row: ValueRow) {
  const text = row.identity();
  if (text.length <= 256) return text;
  // Retain a fixed-size fingerprint for large fields and members.
  let first = 0;
  let second = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    first = (Math.imul(first, 31) + unit) | 0;
    second = (Math.imul(second, 65599) + unit) | 0;
  }
  return `${text.length}:${first}:${second}`;
}

export function rememberSelection(row: ValueRow) {
  return { id: row.id, identity: selectionIdentity(row) };
}

export function findSelection(rows: readonly ValueRow[], selection: ValueViewMemory['selection']) {
  if (!selection) return;
  const likely = rows[Number(selection.id)];
  if (likely && selectionIdentity(likely) === selection.identity) return likely;
  return rows.find((row) => selectionIdentity(row) === selection.identity);
}
