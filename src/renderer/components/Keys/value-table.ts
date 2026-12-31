import { VALUE_MAX_ROWS, type SingleValue, type ValueCell } from '../../../shared/domain/index.js';
import { formatByteSize } from '../../format-number.js';
import type { TableColumn, TableSort } from './DataTable.js';
import { valueJsonText, type JsonNode } from './value-json.js';

export const jsonColumnsLimit = 100;
const previewLength = 180;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hexByte = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

export function decodeValueBytes(encoded: string) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  let text: string | undefined;
  try { text = decoder.decode(bytes); } catch { /* Binary values use Hex. */ }
  return { bytes, text };
}

export function hexValue(bytes: Uint8Array) {
  const lines = [];
  for (let start = 0; start < bytes.length; start += 16) {
    let line = start.toString(16).padStart(8, '0');
    for (let index = start; index < Math.min(start + 16, bytes.length); index++) line += ` ${hexByte[bytes[index]!]}`;
    lines.push(line);
  }
  return lines.join('\n');
}

export function singleText(value: SingleValue) {
  if (value.rawOnly) return undefined;
  return value.decoded ?? decodeValueBytes(value.bytes).text;
}

export interface ValueRow {
  id: string;
  columns: ReadonlyMap<string, string>;
  columnValue(column: string): string | undefined;
  details(): string;
}

type ValueColumn = TableColumn<string> & { order?: 'number' | 'stream' };
export interface ValueTableData { columns: ValueColumn[]; rows: ValueRow[]; limited: boolean; total: number }

const collectionColumns: Record<string, ValueColumn[]> = {
  hash: [{ id: '0', title: 'Field', width: 220 }, { id: '1', title: 'Value', width: 340 }],
  list: [{ id: '0', title: 'Index', width: 100, order: 'number' }, { id: '1', title: 'Value', width: 420 }],
  set: [{ id: '0', title: 'Member', width: 420 }],
  zset: [{ id: '0', title: 'Member', width: 320 }, { id: '1', title: 'Score', width: 130, order: 'number' }],
  stream: [{ id: '0', title: 'ID', width: 190, order: 'stream' }, { id: '1', title: 'Fields', width: 360 }],
};

function byteLabel(encoded: string, full: boolean) {
  const { bytes, text } = decodeValueBytes(encoded);
  if (text !== undefined) return full ? text : preview(text);
  if (full) return `Hex\n${hexValue(bytes)}`;
  const shown = bytes.subarray(0, 48);
  return `Hex ${Array.from(shown, (byte) => hexByte[byte]).join(' ')}${shown.length < bytes.length ? '…' : ''}`;
}

function preview(text: string) {
  return text.length <= previewLength ? text : `${text.slice(0, previewLength)}…`;
}

function cellText(cell: ValueCell, full: boolean): string {
  if (cell.kind === 'bytes') return byteLabel(cell.value, full);
  if (cell.kind === 'text') return cell.value;
  if (cell.kind === 'omitted') return `Omitted (${formatByteSize(cell.value)})`;
  if (!full) {
    const values = cell.value.slice(0, 4).map(([key, value]) => `${byteLabel(key, false)}: ${byteLabel(value, false)}`);
    return preview(values.join(' · ') + (cell.value.length > 4 ? '…' : ''));
  }
  return cell.value.map(([key, value]) => `Field\n${byteLabel(key, true)}\nValue\n${byteLabel(value, true)}`).join('\n\n');
}

export function collectionTable(kind: string, rows: readonly ValueCell[][]): ValueTableData | undefined {
  const columns = collectionColumns[kind];
  if (!columns) return undefined;
  return {
    columns, total: rows.length, limited: false,
    rows: rows.map((cells, index) => ({
      id: String(index),
      columns: new Map(cells.map((cell, index) => [String(index), cellText(cell, false)])),
      columnValue: (column) => {
        const cell = cells[Number(column)];
        return cell && cellText(cell, true);
      },
      details: () => cells.length === 1 ? cellText(cells[0]!, true)
        : cells.map((cell, index) => `${columns[index]?.title}\n${cellText(cell, true)}`).join('\n\n'),
    })),
  };
}

export function jsonTable(source: string, root: JsonNode): ValueTableData | undefined {
  const raw = (node: JsonNode) => source.slice(node.start, node.end);
  const full = (node: JsonNode) => valueJsonText(source, node) ?? raw(node);
  const snippet = (node: JsonNode) => preview(source.slice(node.start, Math.min(node.end, node.start + previewLength + 1)));
  if (root.kind === 'object') {
    return {
      columns: collectionColumns.hash!, total: root.fields.length, limited: root.fields.length > VALUE_MAX_ROWS,
      rows: root.fields.slice(0, VALUE_MAX_ROWS).map((field, index) => ({
        id: String(index),
        columns: new Map([['0', preview(field.key)], ['1', snippet(field.value)]]),
        columnValue: (column) => column === '0' ? field.key : raw(field.value),
        details: () => `${field.token}\n${full(field.value)}`,
      })),
    };
  }
  if (root.kind !== 'array' || !root.items.length || !root.items.every((item) => item.kind === 'object')) return undefined;
  const fields = new Map<string, ValueColumn>();
  let limited = root.items.length > VALUE_MAX_ROWS;
  const rows = root.items.slice(0, VALUE_MAX_ROWS).map((item, index) => {
    const counts = new Map<string, number>();
    const columns = new Map<string, string>();
    const nodes = new Map<string, JsonNode>();
    for (const field of item.fields) {
      const number = (counts.get(field.key) ?? 0) + 1;
      counts.set(field.key, number);
      const id = JSON.stringify([field.key, number]);
      if (!fields.has(id)) {
        if (fields.size >= jsonColumnsLimit) {
          limited = true;
          continue;
        }
        const label = preview(JSON.stringify(field.key));
        fields.set(id, { id, title: number === 1 ? label : `${label} (${number})`, width: 180 });
      }
      nodes.set(id, field.value);
      columns.set(id, snippet(field.value));
    }
    return {
      id: String(index), columns, details: () => full(item),
      columnValue: (column: string) => {
        if (column === 'index') return String(index);
        const node = nodes.get(column);
        return node && raw(node);
      },
    };
  });
  if (!fields.size) {
    fields.set('index', { id: 'index', title: 'Index', width: 100, order: 'number' });
    for (const row of rows) row.columns.set('index', row.id);
  }
  return { columns: [...fields.values()], rows, limited, total: root.items.length };
}

export type ValueFilter = { mode: 'contains' | 'less' | 'more'; text: string };

function numeric(text: string) {
  return text === 'inf' || text === '+inf' ? Infinity : text === '-inf' ? -Infinity : Number(text);
}

export function projectValues(table: ValueTableData, filters: ReadonlyMap<string, ValueFilter>, sort?: TableSort<string>) {
  const criteria = [...filters];
  const rows = criteria.length ? table.rows.filter((row) => criteria.every(([column, filter]) => {
    const value = row.columnValue(column);
    if (value === undefined) return false;
    if (filter.mode === 'contains') return value.toLowerCase().includes(filter.text.toLowerCase());
    return filter.mode === 'less' ? numeric(value) < Number(filter.text) : numeric(value) > Number(filter.text);
  })) : table.rows;
  if (!sort) return rows;
  const order = table.columns.find((column) => column.id === sort.column)?.order;
  const compare = (a: string, b: string) => {
    if (order === 'number') return (numeric(a) > numeric(b) ? 1 : numeric(a) < numeric(b) ? -1 : 0);
    if (order === 'stream') {
      const [aTime = '', aSequence = ''] = a.split('-');
      const [bTime = '', bSequence = ''] = b.split('-');
      return aTime.length - bTime.length || aTime.localeCompare(bTime)
        || aSequence.length - bSequence.length || aSequence.localeCompare(bSequence);
    }
    return a.localeCompare(b);
  };
  const direction = sort.direction === 'ascending' ? 1 : -1;
  return rows.map((row) => ({ row, value: row.columnValue(sort.column) })).sort(({ value: left }, { value: right }) => {
    if (left === undefined) return right === undefined ? 0 : 1;
    if (right === undefined) return -1;
    return direction * compare(left, right);
  }).map(({ row }) => row);
}
