import { useMemo, useState } from 'react';
import { formatNumber } from '../../format-number.js';
import { DataTable, type TableSort } from './DataTable.js';
import { projectValues, type ValueFilter, type ValueRow, type ValueTableData } from './value-table.js';

export function ValueTable({ active, table, selected, onOpen }: {
  active: boolean; table: ValueTableData; selected?: string; onOpen(row: ValueRow): void;
}) {
  const [sort, setSort] = useState<TableSort<string>>();
  const [filters, setFilters] = useState(new Map<string, ValueFilter>());
  const rows = useMemo(() => projectValues(table, filters, sort), [table, filters, sort]);
  return <DataTable label="Value table" active={active} columns={table.columns} rows={rows}
    rowId={(row) => row.id} cells={(row) => table.columns.map((column) => row.columns.get(column.id) ?? '—')}
    selected={selected} onOpen={onOpen} sort={sort} onSort={setSort}
    hint="Filters and sort apply to loaded items only."
    isFiltered={(column) => filters.has(column)} onClearFilters={() => setFilters(new Map())}
    filter={(column, title, id, close) => {
      const value = filters.get(column);
      const update = (filter?: ValueFilter) => {
        const next = new Map(filters);
        if (filter) next.set(column, filter);
        else next.delete(column);
        setFilters(next);
        close();
      };
      return <ValueFilterEditor key={column} id={id} title={title} value={value} onClose={close}
        numeric={table.columns.find((item) => item.id === column)?.order === 'number'} onChange={update} />;
    }}
    options={<div className="keys-table-options" aria-label="Value table results">
      <span role="status">{formatNumber(rows.length)} of {formatNumber(table.rows.length)} loaded</span>
      {filters.size > 0 && rows.length === 0 && <span>No matches in the loaded items.</span>}
    </div>} />;
}

function ValueFilterEditor({ id, title, numeric, value, onChange, onClose }: {
  id: string; title: string; numeric: boolean; value?: ValueFilter; onChange(value?: ValueFilter): void; onClose(): void;
}) {
  const [mode, setMode] = useState<ValueFilter['mode']>(value?.mode ?? 'contains');
  return <form id={id} className="keys-filter-editor keys-controls" aria-label={`Filter ${title}`}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}
    onSubmit={(event) => {
      event.preventDefault();
      const text = String(new FormData(event.currentTarget).get('value') ?? '');
      onChange(text ? { mode, text } : undefined);
    }}>
    {numeric && <label className="form-field">Comparison
      <select className="form-input" value={mode} onChange={(event) => setMode(event.target.value as ValueFilter['mode'])}>
        <option value="contains">Contains</option>
        <option value="less">Less than</option>
        <option value="more">More than</option>
      </select>
    </label>}
    <label className="form-field">{mode === 'contains' ? `${title} contains` : 'Amount'}
      <input className="form-input" name="value" maxLength={1024} defaultValue={value?.text} autoFocus
        type={mode === 'contains' ? 'text' : 'number'} step="any" />
    </label>
    <button type="submit" className="btn btn-primary">Apply filter</button>
    {value && <button type="button" className="btn" onClick={() => onChange()}>Remove filter</button>}
  </form>;
}
