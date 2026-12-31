import { useState } from 'react';
import { JSON_KEY_TYPE } from '../../../shared/domain/index.js';
import { durationUnits, sizeUnits, type KeyColumn, type KeyFilters } from './key-table.js';

const defaultTypes = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'vectorset'];

export function KeyFilterEditor({ id, column, title, filters, types, redis, onChange, onClose }: {
  id: string; column: KeyColumn; title: string; filters: KeyFilters; types: string[]; redis: boolean;
  onChange(filters: KeyFilters): void; onClose(): void;
}) {
  const range = column === 'ttl' || column === 'size' ? filters[column] : undefined;
  const [mode, setMode] = useState(range?.mode ?? 'less');
  const units = column === 'ttl' ? durationUnits : sizeUnits;
  const amount = range && range.mode !== 'persistent' ? range.value : '';
  const unit = range && range.mode !== 'persistent' ? range.unit : Object.keys(units)[0];
  const options = [...new Set([...(redis ? defaultTypes : []), ...types, ...(filters.type ? [filters.type] : [])])].sort();

  function apply(data: FormData) {
    const next = { ...filters };
    delete next[column];
    const value = String(data.get('value') ?? '');
    if (column === 'name' || column === 'type') {
      if (value) next[column] = value;
    } else {
      const mode = data.get('mode');
      const selectedUnit = String(data.get('unit'));
      const threshold = Number(value);
      if (column === 'ttl' && mode === 'persistent') next.ttl = { mode };
      else if ((mode === 'less' || mode === 'more') && value && Number.isFinite(threshold) && threshold >= 0) {
        if (column === 'ttl' && Object.hasOwn(durationUnits, selectedUnit)) {
          next.ttl = { mode, value: threshold, unit: selectedUnit as keyof typeof durationUnits };
        } else if (column === 'size' && Object.hasOwn(sizeUnits, selectedUnit)) {
          next.size = { mode, value: threshold, unit: selectedUnit as keyof typeof sizeUnits };
        }
      }
    }
    onChange(next);
    onClose();
  }

  return <form id={id} className="keys-filter-editor keys-controls" aria-label={`Filter ${title}`}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}
    onSubmit={(event) => { event.preventDefault(); apply(new FormData(event.currentTarget)); }}>
    {column === 'name' ? <label className="form-field">Name contains
      <input className="form-input" name="value" maxLength={1024} defaultValue={filters.name} autoFocus />
    </label> : column === 'type' ? <label className="form-field">{title} is
      <select className="form-input" name="value" defaultValue={filters.type ?? ''} autoFocus>
        <option value="">Any type</option>
        {options.map((type) => <option key={type} value={type}>{type === JSON_KEY_TYPE ? 'JSON' : type}</option>)}
      </select>
    </label> : <>
      <label className="form-field">{title}
        <select className="form-input" name="mode" aria-label={title} value={mode} autoFocus
          onChange={(event) => setMode(event.target.value as typeof mode)}>
          {column === 'ttl' && <option value="persistent">No expiry</option>}
          <option value="less">Less than</option><option value="more">More than</option>
        </select>
      </label>
      <label className="form-field">Amount
        <input className="form-input" type="number" name="value" step="any" min="0" max="1000000000000"
          required defaultValue={amount} disabled={mode === 'persistent'} />
      </label>
      <label className="form-field">Unit
        <select className="form-input" name="unit" aria-label="Unit" defaultValue={unit} disabled={mode === 'persistent'}>
          {Object.keys(units).map((value) => <option key={value}>{value}</option>)}
        </select>
      </label>
    </>}
    <button type="submit" className="btn btn-primary">Apply filter</button>
    {filters[column] && <button type="button" className="btn" onClick={() => {
      const next = { ...filters }; delete next[column]; onChange(next); onClose();
    }}>Remove filter</button>}
  </form>;
}
