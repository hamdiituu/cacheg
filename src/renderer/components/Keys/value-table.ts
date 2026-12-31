import { VALUE_MAX_ROWS, type SingleValue, type ValueCell } from '../../../shared/domain/index.js';
import { formatByteSize } from '../../format-number.js';
import type { TableColumn, TableSort } from './DataTable.js';
import { jsonCellKind, textCellKind, type CellKind } from './value-kinds.js';
import { parseValueJson, valueJsonText, type JsonNode } from './value-json.js';

export const jsonColumnsLimit = 100;
const previewLength = 180;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hexByte = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

export function decodeValueBytes(encoded: string) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  let text: string | undefined;
  try {
    const decoded = decoder.decode(bytes);
    if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(decoded)) text = decoded;
  } catch { /* Binary values use Hex. */ }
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
  cellKind?(column: string): CellKind | undefined;
  details(): string;
}

export type ValueColumn = TableColumn<string> & { order?: 'number' | 'stream'; numeric?: boolean };
export interface ValueTableData { columns: ValueColumn[]; rows: ValueRow[]; limited: boolean; total: number }

const collectionColumns: Record<string, ValueColumn[]> = {
  hash: [{ id: '0', title: 'Field', width: 220, field: true }, { id: '1', title: 'Value', width: 340 }],
  list: [{ id: '0', title: 'Index', width: 100, order: 'number' }, { id: '1', title: 'Value', width: 420 }],
  set: [{ id: '0', title: 'Member', width: 420 }],
  zset: [{ id: '0', title: 'Member', width: 320 }, { id: '1', title: 'Score', width: 130, order: 'number' }],
  stream: [{ id: '0', title: 'ID', width: 190, order: 'stream' }, { id: '1', title: 'Fields', width: 360 }],
};

function byteLabel(encoded: string, full: boolean, decoded = decodeValueBytes(encoded)) {
  const { bytes, text } = decoded;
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

function collectionTextKind(text: string): CellKind {
  if (/^\s*(?:\{|\[)/.test(text)) {
    const kind = text.length > previewLength ? 'unformatted' : parseValueJson(text)?.kind;
    if (kind === 'array' || kind === 'object' || kind === 'unformatted') return 'json';
  }
  return textCellKind(text);
}

export function collectionTable(kind: string, rows: readonly ValueCell[][]): ValueTableData | undefined {
  const columns = collectionColumns[kind];
  if (!columns) return undefined;
  return {
    columns, total: rows.length, limited: false,
    rows: rows.map((cells, index) => {
      const kinds: CellKind[] = [];
      const labels = new Map(cells.map((cell, index) => {
        const decoded = cell.kind === 'bytes' ? decodeValueBytes(cell.value) : undefined;
        const label = cell.kind === 'bytes' ? byteLabel(cell.value, false, decoded) : cellText(cell, false);
        kinds[index] = cell.kind === 'omitted' ? 'muted' : decoded && decoded.text === undefined ? 'binary'
          : columns[index]?.field ? 'field' : columns[index]?.order === 'number' ? 'number'
            : collectionTextKind(decoded?.text ?? label);
        return [String(index), label];
      }));
      return {
        id: String(index),
        columns: labels,
        cellKind: (column) => kinds[Number(column)],
        columnValue: (column) => {
          const cell = cells[Number(column)];
          return cell && cellText(cell, true);
        },
        details: () => cells.length === 1 ? cellText(cells[0]!, true)
          : cells.map((cell, index) => `${columns[index]?.title}\n${cellText(cell, true)}`).join('\n\n'),
      };
    }),
  };
}

export function jsonTable(source: string, root: JsonNode): ValueTableData | undefined {
  const raw = (node: JsonNode) => source.slice(node.start, node.end);
  const full = (node: JsonNode) => valueJsonText(source, node) ?? raw(node);
  const kind = (node: JsonNode) => jsonCellKind(source, node);
  const contents = (node: JsonNode) => kind(node) === 'text' ? JSON.parse(raw(node)) as string : raw(node);
  const shown = (node: JsonNode): { text: string; kind: CellKind } => {
    const type = kind(node);
    if (type === 'text') {
      const text = contents(node);
      return { text: preview(text), kind: textCellKind(text) };
    }
    return { text: preview(source.slice(node.start, Math.min(node.end, node.start + previewLength + 1))), kind: type };
  };
  if (root.kind === 'object') {
    return {
      columns: collectionColumns.hash!.map((column) => column.id === '1'
        ? { ...column, numeric: root.fields.some((field) => kind(field.value) === 'number') } : column), total: root.fields.length, limited: root.fields.length > VALUE_MAX_ROWS,
      rows: root.fields.slice(0, VALUE_MAX_ROWS).map((field, index) => {
        const cell = shown(field.value);
        return {
          id: String(index), columns: new Map([['0', preview(field.key)], ['1', cell.text]]),
          cellKind: (column) => column === '0' ? 'field' : cell.kind,
          columnValue: (column) => column === '0' ? field.key : contents(field.value),
          details: () => `${field.token}\n${full(field.value)}`,
        };
      }),
    };
  }
  if (root.kind !== 'array' || !root.items.length || !root.items.every((item) => item.kind === 'object')) return undefined;
  const fields = new Map<string, ValueColumn>();
  let limited = root.items.length > VALUE_MAX_ROWS;
  const rows = root.items.slice(0, VALUE_MAX_ROWS).map((item, index) => {
    const counts = new Map<string, number>();
    const columns = new Map<string, string>();
    const nodes = new Map<string, { node: JsonNode; kind: CellKind }>();
    for (const field of item.fields) {
      const number = (counts.get(field.key) ?? 0) + 1;
      counts.set(field.key, number);
      const id = JSON.stringify([field.key, number]);
      if (!fields.has(id)) {
        if (fields.size >= jsonColumnsLimit) {
          limited = true;
          continue;
        }
        const label = preview(field.key) || 'Empty name';
        fields.set(id, { id, title: number === 1 ? label : `${label} (${number})`, width: 180, field: true });
      }
      const cell = shown(field.value);
      if (cell.kind === 'number') fields.get(id)!.numeric = true;
      nodes.set(id, { node: field.value, kind: cell.kind });
      columns.set(id, cell.text);
    }
    return {
      id: String(index), columns, details: () => full(item),
      cellKind: (column: string) => {
        if (column === 'index') return 'number';
        return nodes.get(column)?.kind;
      },
      columnValue: (column: string) => {
        if (column === 'index') return String(index);
        const cell = nodes.get(column);
        return cell && contents(cell.node);
      },
    };
  });
  if (!fields.size) {
    fields.set('index', { id: 'index', title: 'Index', width: 100, order: 'number' });
    for (const row of rows) row.columns.set('index', row.id);
  }
  return { columns: [...fields.values()], rows, limited, total: root.items.length };
}

export const textComparisons = [
  ['contains', 'Contains'], ['equals', 'Is exactly'], ['starts', 'Starts with'], ['ends', 'Ends with'],
] as const;
export const numberComparisons = [['less', 'Less than'], ['more', 'More than'], ['between', 'Between']] as const;
export type ValueFilter = {
  mode: typeof textComparisons[number][0] | typeof numberComparisons[number][0];
  text: string;
  end?: string;
};

function decimal(text: string) {
  const match = /^([+-]?)([0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(text);
  if (!match || !(match[2] || match[3])) return undefined;
  const whole = match[2] ?? '';
  const digits = whole + (match[3] ?? '');
  const start = digits.search(/[1-9]/);
  if (start < 0) return { sign: 0, power: 0n, digits: '' };
  return {
    sign: match[1] === '-' ? -1 : 1,
    power: BigInt(match[4] ?? 0) + BigInt(whole.length - start),
    digits: digits.slice(start).replace(/0+$/, ''),
  };
}

export function compareValueNumbers(left: string, right: string): number | undefined {
  const infinity = (text: string) => text === '-inf' ? -1 : text === 'inf' || text === '+inf' ? 1 : 0;
  const aInf = infinity(left);
  const bInf = infinity(right);
  const a = aInf ? undefined : decimal(left);
  const b = bInf ? undefined : decimal(right);
  if ((!aInf && !a) || (!bInf && !b)) return undefined;
  if (aInf || bInf) return Math.sign(aInf - bInf);
  if (a!.sign !== b!.sign) return a!.sign - b!.sign;
  // Equal powers compare the significant digits lexicographically. Trailing zeros were removed.
  const order = a!.power < b!.power ? -1 : a!.power > b!.power ? 1
    : a!.digits < b!.digits ? -1 : a!.digits > b!.digits ? 1 : 0;
  return a!.sign * order;
}

export function isNumericFilter(mode: ValueFilter['mode']) {
  return mode === 'less' || mode === 'more' || mode === 'between';
}

function matchesFilter(row: ValueRow, column: string, filter: ValueFilter): boolean {
  return matchesValue(row.columnValue(column), row.cellKind?.(column) === 'number', filter);
}

export function matchesValue(value: string | undefined, numeric: boolean, filter: ValueFilter): boolean {
  if (value === undefined) return false;
  if (isNumericFilter(filter.mode)) {
    if (!numeric) return false;
    const lower = compareValueNumbers(value, filter.text);
    if (lower === undefined) return false;
    if (filter.mode === 'less') return lower < 0;
    if (filter.mode === 'more') return lower > 0;
    const upper = compareValueNumbers(value, filter.end ?? '');
    return lower >= 0 && upper !== undefined && upper <= 0;
  }
  const actual = value.toLowerCase();
  const target = filter.text.toLowerCase();
  if (filter.mode === 'starts') return actual.startsWith(target);
  if (filter.mode === 'ends') return actual.endsWith(target);
  if (filter.mode === 'equals') return actual === target;
  return actual.includes(target);
}

export function projectValues(table: ValueTableData, filters: ReadonlyMap<string, ValueFilter>, sort?: TableSort<string>) {
  const criteria = [...filters];
  const rows = criteria.length ? table.rows.filter((row) => criteria.every(([column, filter]) => matchesFilter(row, column, filter))) : table.rows;
  if (!sort) return rows;
  const order = table.columns.find((column) => column.id === sort.column)?.order;
  const direction = sort.direction === 'ascending' ? 1 : -1;
  const cell = (row: ValueRow) => ({ row, value: row.columnValue(sort.column), kind: row.cellKind?.(sort.column) });
  return rows.map(cell).sort((a, b) => {
    if (a.value === undefined) return b.value === undefined ? 0 : 1;
    if (b.value === undefined) return -1;
    if (a.kind === 'number' && b.kind === 'number') return direction * (compareValueNumbers(a.value, b.value) ?? 0);
    if (a.kind === 'number' || b.kind === 'number') return direction * (a.kind === 'number' ? -1 : 1);
    if (order === 'stream') {
      const [aTime = '', aSequence = ''] = a.value.split('-');
      const [bTime = '', bSequence = ''] = b.value.split('-');
      return direction * (aTime.length - bTime.length || aTime.localeCompare(bTime)
        || aSequence.length - bSequence.length || aSequence.localeCompare(bSequence));
    }
    return direction * a.value.localeCompare(b.value);
  }).map(({ row }) => row);
}
