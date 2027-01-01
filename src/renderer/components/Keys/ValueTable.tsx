import type { ValueViewMemory } from './value-view-memory.js';
import { useMemo, useState } from 'react';
import { ColouredCell } from './KeyColours.js';
import { formatNumber } from '../../format-number.js';
import { DataTable, type TableSort } from './DataTable.js';
import { compareValueNumbers, isNumericFilter, numberComparisons, projectValues, textComparisons, type ValueFilter, type ValueRow, type ValueTableData } from './value-table.js';

export function ValueTable({ active, table, selected, onOpen, memory, restorePending }: {
  active: boolean; table: ValueTableData; selected?: string; onOpen(row: ValueRow): void;
  memory?: ValueViewMemory['table']; restorePending?: boolean;
}) {
  const [sort, setSort] = useState<TableSort<string> | undefined>(() => memory?.sort);
  const [filters, setFilters] = useState(() => memory?.filters ?? new Map<string, ValueFilter>());
  const changeSort = (next?: TableSort<string>) => {
    if (memory) memory.sort = next;
    setSort(next);
  };
  const changeFilters = (next: Map<string, ValueFilter>) => {
    if (memory) memory.filters = next;
    setFilters(next);
  };
  const rows = useMemo(() => projectValues(table, filters, sort), [table, filters, sort]);
  return <DataTable label="Value table" active={active} columns={table.columns} rows={rows}
    rowId={(row) => row.id} cells={(row) => table.columns.map((column) => row.columns.get(column.id) ?? '—')}
    renderCell={(row, column, text) => {
      const kind = row.cellKind?.(column);
      if (!row.columns.has(column)) return <span className="value-cell-muted" aria-label="Missing value">—</span>;
      return <ColouredCell kind={kind ?? 'text'} text={text} />;
    }}
    copyCell={(row, column) => row.copy(column, table.columns.find(({ id }) => id === column)?.title ?? 'Value')}
    selected={selected} onOpen={onOpen} sort={sort} onSort={changeSort} scrollMemory={memory?.scroll} restorePending={restorePending}
    hint="Filters and sort apply to loaded items only."
    isFiltered={(column) => filters.has(column)} onClearFilters={() => changeFilters(new Map())}
    filter={(column, title, id, close) => {
      const value = filters.get(column);
      const update = (filter?: ValueFilter) => {
        const next = new Map(filters);
        if (filter) next.set(column, filter);
        else next.delete(column);
        changeFilters(next);
        close();
      };
      return <ValueFilterEditor key={column} id={id} title={title} value={value} onClose={close}
        numeric={table.columns.some((item) => item.id === column && (item.order === 'number' || item.numeric))} onChange={update} />;
    }}
    options={<div className="keys-table-options" aria-label="Value table results">
      <span role="status">{formatNumber(rows.length)} of {formatNumber(table.rows.length)} loaded</span>
      {filters.size > 0 && rows.length === 0 && <span>No matches in the loaded items.</span>}
    </div>} />;
}

export function ValueFilterEditor({ id, title, numeric, value, onChange, onClose }: {
  id: string; title: string; numeric: boolean; value?: ValueFilter; onChange(value?: ValueFilter): void; onClose(): void;
}) {
  const [mode, setMode] = useState<ValueFilter['mode']>(value?.mode ?? 'contains');
  const [error, setError] = useState('');
  const numericMode = isNumericFilter(mode);
  return <form id={id} className="keys-filter-editor keys-controls" aria-label={`Filter ${title}`}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}
    onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const text = String(data.get('value') ?? '');
      const end = mode === 'between' ? String(data.get('end') ?? '') : undefined;
      const comparison = compareValueNumbers(text, end ?? text);
      if (numericMode && (comparison === undefined || comparison > 0)) {
        setError('Enter valid numbers in ascending order.');
        return;
      }
      onChange(text || mode === 'equals' ? { mode, text, end } : undefined);
    }}>
    <label className="form-field">Comparison
      <select className="form-input" value={mode} onChange={(event) => { setMode(event.target.value as ValueFilter['mode']); setError(''); }}>
        {[...textComparisons, ...(numeric ? numberComparisons : [])].map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select>
    </label>
    <label className="form-field">{mode === 'contains' ? `${title} contains` : mode === 'between' ? 'Minimum' : numericMode ? 'Amount' : title}
      <input className="form-input" name="value" maxLength={1024} defaultValue={value?.text} autoFocus />
    </label>
    {mode === 'between' && <label className="form-field">Maximum
      <input className="form-input" name="end" maxLength={1024} defaultValue={value?.end} />
    </label>}
    <button type="submit" className="btn btn-primary">Apply filter</button>
    {value && <button type="button" className="btn" onClick={() => onChange()}>Remove filter</button>}
    {error && <span role="alert">{error}</span>}
  </form>;
}
