import type { KeyPreview, ValueCell } from '../../../shared/domain/index.js';
import { formatByteSize } from '../../format-number.js';
import type { TableSort } from './DataTable.js';
import type { KeyEntry } from './key-names.js';
import { parseValueJson } from './value-json.js';
import { compareValueNumbers, decodeValueBytes, matchesValue, type ValueFilter } from './value-table.js';

export const previewColumn = 'preview';
export const previewBudget = 48 * 1024 * 1024;
export const fieldLimit = 100;
export const fieldSelectionLimit = 16;
const fieldNameLimit = 256;

export type FieldColumn = { id: string; title: string };
type Cell = { text: string; numeric?: boolean; blank?: boolean };
const blankField: Cell = { text: '', blank: true };
type Sample = {
  state: 'complete' | 'prefix' | 'collection';
  value: Cell;
  fields?: Map<string, Cell>;
  fieldState: 'object' | 'blank' | 'unknown';
};
export type PreviewRecord = Sample | { state: 'gone' | 'large' | 'unavailable' | 'budget' };

function byteText(bytes: string) {
  const decoded = decodeValueBytes(bytes);
  return decoded.text ?? Array.from(decoded.bytes, (byte) => byte.toString(16).padStart(2, '0')).join(' ');
}

function itemText(cell: ValueCell): string {
  switch (cell.kind) {
    case 'bytes': return byteText(cell.value);
    case 'text': return cell.value;
    case 'omitted': return `[${formatByteSize(cell.value)} omitted]`;
    case 'fields': return cell.value.map(([key, value]) => `${byteText(key)}: ${byteText(value)}`).join(', ');
  }
}

export class KeyPreviewCache {
  readonly records = new Map<string, PreviewRecord>();
  readonly fields = new Map<string, FieldColumn>();
  readonly counts = { large: 0, budget: 0, unavailable: 0, prefix: 0, collection: 0, complete: 0, gone: 0 };
  private fieldCounts = new Map<string, number>();
  private costs = new Map<string, number>();
  private bytes = 0;

  delete(key: string) {
    const record = this.records.get(key);
    if (record) this.counts[record.state]--;
    if (record && 'value' in record) for (const id of record.fields?.keys() ?? []) {
      const remaining = (this.fieldCounts.get(id) ?? 1) - 1;
      if (remaining > 0) this.fieldCounts.set(id, remaining);
      else {
        this.fieldCounts.delete(id);
        this.fields.delete(id);
      }
    }
    this.records.delete(key);
    this.bytes -= this.costs.get(key) ?? 0;
    this.costs.delete(key);
  }

  add(key: string, reply: KeyPreview, selected: readonly FieldColumn[]) {
    this.delete(key);
    let record: PreviewRecord;
    let cost = 0;
    const found = new Map<string, FieldColumn>();
    if (reply.status === 'single') {
      const { value } = reply;
      const decoded = value.decoded ?? (value.rawOnly ? undefined : decodeValueBytes(value.bytes).text);
      const text = decoded ?? byteText(value.bytes);
      const json = value.truncated || decoded === undefined ? undefined : parseValueJson(text);
      const fields = new Map<string, Cell>();
      cost = 112 + text.length * 2;
      const occurrences = new Map<string, number>();
      for (const field of json?.kind === 'object' ? json.fields : []) {
        if (field.key.length > fieldNameLimit) continue;
        const occurrence = (occurrences.get(field.key) ?? 0) + 1;
        occurrences.set(field.key, occurrence);
        const id = JSON.stringify([field.key, occurrence]);
        const remembered = selected.find((column) => column.id === id);
        const known = this.fields.get(id) ?? found.get(id) ?? remembered;
        if (!known && this.fields.size + found.size >= fieldLimit) continue;
        const token = text.slice(field.value.start, field.value.end);
        const numeric = field.value.kind === 'scalar' && /^[-0-9]/.test(token);
        const content = token.startsWith('"') ? JSON.parse(token) as string : token;
        if (!this.fields.has(id) && this.fields.size + found.size < fieldLimit) {
          const label = field.key.trim() ? field.key : JSON.stringify(field.key);
          found.set(id, known ?? { id, title: occurrence === 1 ? label : `${label} (occurrence ${occurrence})` });
        }
        fields.set(known?.id ?? id, { text: content, numeric });
        cost += 80 + 2 * (content.length + id.length);
      }
      record = { state: value.truncated ? 'prefix' : 'complete',
        value: { text, numeric: json?.kind === 'scalar' && /^\s*[-0-9]/.test(text) },
        fields: fields.size ? fields : undefined,
        fieldState: value.truncated || json?.kind === 'unformatted' ? 'unknown' : json?.kind === 'object' ? 'object' : 'blank' };
    } else if (reply.status === 'collection') {
      const text = reply.rows.map((row) => row.map(itemText).join(' · ')).join(' | ').slice(0, 1024);
      record = { state: 'collection', value: { text }, fieldState: 'blank' };
      cost = 112 + text.length * 2;
    } else {
      record = { state: reply.status };
    }
    if (this.bytes + cost <= previewBudget) {
      this.bytes += cost;
      if (cost) this.costs.set(key, cost);
      for (const [id, column] of found) this.fields.set(id, column);
      if ('value' in record) for (const id of record.fields?.keys() ?? []) {
        this.fieldCounts.set(id, (this.fieldCounts.get(id) ?? 0) + 1);
      }
    } else {
      // A small status per checked key is bounded separately by the listing cap.
      record = { state: 'budget' };
    }
    this.counts[record.state]++;
    this.records.set(key, record);
  }
}

export function previewCell(record: PreviewRecord | undefined, column: string) {
  if (!record || !('value' in record)) return undefined;
  if (column === previewColumn) return record.value;
  return record.fieldState === 'blank' ? blankField : record.fields?.get(column);
}

export function previewLabel(record: PreviewRecord | undefined, column: string) {
  const cell = previewCell(record, column);
  if (cell) {
    if (cell.blank) return '';
    const text = cell.text === '' ? 'Empty' : cell.text;
    return column === previewColumn && record?.state === 'prefix' ? `Prefix · ${text}…`
      : column === previewColumn && record?.state === 'collection' ? `Sample · ${text}` : text;
  }
  if (record?.state === 'gone') return 'Gone';
  if (column !== previewColumn) return record && 'value' in record && record.fieldState === 'object' ? 'Missing' : 'Unknown';
  if (!record) return 'Pending';
  if (record.state === 'large') return 'Skipped: size limit';
  if (record.state === 'budget') return 'Skipped: memory limit';
  if (record.state === 'unavailable') return 'Unavailable';
  return 'Unknown';
}

export function projectPreviews(
  rows: KeyEntry[], cache: KeyPreviewCache, filters: ReadonlyMap<string, ValueFilter>, sort?: TableSort<string>,
) {
  const criteria = [...filters];
  const filtered = criteria.length ? rows.filter(({ binary }) => criteria.every(([column, filter]) => {
    const cell = previewCell(cache.records.get(binary), column);
    return matchesValue(cell?.numeric ? cell.text.trim() : cell?.text, !!cell?.numeric, filter);
  })) : rows;
  if (!sort) return filtered;
  const direction = sort.direction === 'ascending' ? 1 : -1;
  return filtered.map((row) => ({ row, cell: previewCell(cache.records.get(row.binary), sort.column) })).sort((a, b) => {
    if (!a.cell) return b.cell ? 1 : 0;
    if (!b.cell) return -1;
    if (a.cell.numeric && b.cell.numeric) return direction * (compareValueNumbers(a.cell.text.trim(), b.cell.text.trim()) ?? 0);
    if (!!a.cell.numeric !== !!b.cell.numeric) return direction * (a.cell.numeric ? -1 : 1);
    return direction * a.cell.text.localeCompare(b.cell.text);
  }).map(({ row }) => row);
}
