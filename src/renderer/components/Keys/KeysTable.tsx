import { copyJsonText, keyCopy } from './copy-value.js';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import type { KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { type KeyEntry } from './key-names.js';
import { detailRequirement, filterKeys, keyColumns, sortKeys, tableColumns, tableDetail, tableName, type KeyFilters, type KeySort } from './key-table.js';
import { KeyFilterEditor } from './KeyFilterEditor.js';
import { useKeyDetails } from './use-key-details.js';
import { ColouredCell, KeyTtlText, KeyTypeBadge } from './KeyColours.js';
import { formatKeyTtl } from './key-ttl.js';
import { formatByteSize, formatNumber } from '../../format-number.js';
import { DataTable, type TableSort } from './DataTable.js';
import { fieldLimit, fieldSelectionLimit, previewBudget, previewColumn, previewCell, previewLabel, projectPreviews, type FieldColumn } from './key-previews.js';
import { useKeyPreviews } from './use-key-previews.js';
import { ValueFilterEditor } from './ValueTable.js';
import type { ValueFilter } from './value-table.js';

const valueColumn = { id: previewColumn, title: 'Value preview' };
function isKeyColumn(column: string): column is KeySort['column'] {
  return Object.hasOwn(keyColumns, column);
}

export function KeysTable({ id, scope, entries, binaryNameOrder, active, visible, selected, onOpen, foreground, hasMore, onLoadMore, refreshed, columns: chosen, onColumns }: {
  id: string; scope: KeyScope; entries: KeyEntry[]; binaryNameOrder?: KeyEntry[]; active: boolean; visible: boolean;
  columns: FieldColumn[]; onColumns(columns: FieldColumn[]): void;
  selected?: string; onOpen(entry: KeyEntry): void; foreground: RefObject<number>; hasMore: boolean; onLoadMore(): void; refreshed?: { entry: KeyEntry };
}) {
  const [error, setError] = useState('');
  const [{ first, last, ready }, setViewport] = useState({ first: 0, last: 0, ready: false });
  const onViewport = useCallback((first: number, last: number, ready: boolean) => {
    setViewport({ first, last, ready });
  }, []);
  const [sort, setSort] = useState<KeySort>();
  const [filters, setFilters] = useState<KeyFilters>({});
  const [valueFilters, setValueFilters] = useState(new Map<string, ValueFilter>());
  const [valueSort, setValueSort] = useState<TableSort<string>>();
  const [discover, setDiscover] = useState(false);
  const [previewRows, setPreviewRows] = useState<KeyEntry[]>([]);
  const [projection, setProjection] = useState<{ order: KeyEntry[]; through: number }>();
  const columns = [...tableColumns(scope.kind).map((id) => ({
    id, ...keyColumns[id],
    title: id === 'type' && scope.kind === 'hazelcast' ? 'Key type' : keyColumns[id].title,
    hint: id === 'size' ? scope.kind === 'redis' ? 'Estimated memory usage' : 'Snapshot item size' : undefined,
  })), ...chosen.map((column) => ({ ...column, width: 210, field: column.id !== previewColumn, fieldName: column.id === previewColumn ? undefined : (JSON.parse(column.id) as [string, number])[0], hint: column.id === previewColumn ? 'Bounded value preview' : 'JSON object field' }))];
  const filtered = Object.keys(filters).length > 0;
  const requirement = detailRequirement(scope.kind, filters, sort);
  const { cache, sizes, revision, acceptVisible, running, pending, error: sweepError, stop, resume } =
    useKeyDetails(id, scope, entries, active && visible, requirement, foreground, () => project(filters, sort));
  const withNewKeys = useMemo(() => {
    if (!projection || projection.through === entries.length) return projection;
    const added = filterKeys(entries.slice(projection.through), scope.kind, filters, cache, sizes, Date.now());
    return { order: added.length ? projection.order.concat(added) : projection.order, through: entries.length };
  }, [entries, projection, scope.kind, filters, cache, sizes]);
  const baseOrder = withNewKeys?.order ?? entries;
  const valueSweep = valueFilters.size > 0 || !!valueSort;
  const preview = useKeyPreviews({ id, scope, entries, visible: previewRows,
    active: active && visible && (chosen.length > 0 || discover), sweep: discover || valueSweep, foreground, selected: chosen, refreshed });
  const ordered = useMemo(() => {
    if (preview.settled === 0 && !valueSweep) return baseOrder;
    return projectPreviews(baseOrder, preview.cache, valueFilters, valueSort);
  }, [baseOrder, preview.cache, preview.settled, valueFilters, valueSort, valueSweep]);
  useLayoutEffect(() => {
    const next = ready ? ordered.slice(first, last) : [];
    setPreviewRows((previous) => previous.length === next.length && previous.every((row, index) => row === next[index]) ? previous : next);
  }, [first, last, ordered, ready]);
  const checked = preview.cache.records.size;
  const previewsRequested = chosen.length > 0 || discover || checked > 0;
  useEffect(() => {
    if (discover && checked === entries.length && !preview.running) setDiscover(false);
  }, [checked, discover, entries.length, preview.running]);
  const anyFilter = filtered || valueFilters.size > 0;
  useLayoutEffect(() => {
    if (withNewKeys !== projection) setProjection(withNewKeys);
  }, [withNewKeys, projection]);

  const refreshWrittenRow = useEffectEvent(async (entry: KeyEntry, current: () => boolean) => {
    try {
      if (scope.kind === 'redis') {
        const value = await window.cacheg.keys.inspect(id, scope, [btoa(entry.binary)], true);
        if (!current()) return;
        acceptVisible([entry], value);
      }
      project(filters, sort);
    } catch (cause) {
      if (current()) setError(errorMessage(cause));
    }
  });
  useEffect(() => {
    if (!refreshed) return;
    let current = true;
    void refreshWrittenRow(refreshed.entry, () => current);
    return () => { current = false; };
  }, [refreshed]);

  function availableTypes() {
    const options = new Set<string>();
    if (scope.kind === 'redis') {
      for (const detail of cache.values()) if (detail.exists) options.add(detail.kind);
    } else {
      for (const entry of entries) {
        const type = entry.keyType ?? entry.snapshot?.kind;
        if (type) options.add(type);
      }
    }
    return [...options];
  }

  // A sort changes the order only. Reads are driven by mounting, scrolling,
  // window size and listing updates, using the viewport at dispatch time.
  const readVisible = useEffectEvent(async (isCurrent: () => boolean) => {
    const names = ordered.slice(first, last).filter((entry) => !sizes.has(entry.binary));
    try {
      for (let index = 0; isCurrent() && index < names.length; index += 64) {
        const batch = names.slice(index, index + 64);
        const result = await window.cacheg.keys.inspect(id, scope, batch.map((entry) => btoa(entry.binary)), true);
        if (!isCurrent()) return;
        acceptVisible(batch, result);
        setError('');
      }
    } catch (caught) {
      if (isCurrent()) setError(errorMessage(caught));
    }
  });

  useEffect(() => {
    if (!active || !visible || scope.kind !== 'redis' || !ready || (filtered && !requirement)) return;
    let current = true;
    let dispatched = false;
    const timer = window.setTimeout(() => {
      dispatched = true;
      foreground.current++;
      void readVisible(() => current).finally(() => { foreground.current--; });
    }, 90);
    return () => {
      current = false;
      if (!dispatched) window.clearTimeout(timer);
    };
  }, [active, visible, scope.kind, entries, first, last, ready, filtered, requirement, foreground]);

  function project(nextFilters: KeyFilters, nextSort?: KeySort) {
    const hasFilters = Object.keys(nextFilters).length > 0;
    if (!hasFilters && !nextSort) {
      setProjection(undefined);
      return;
    }
    const now = Date.now();
    const matches = filterKeys(entries, scope.kind, nextFilters, cache, sizes, now);
    const byName = nextSort?.column === 'name' && !hasFilters ? binaryNameOrder : undefined;
    const order = nextSort
      ? byName ? nextSort.direction === 'ascending' ? byName : byName.slice().reverse()
        : sortKeys(matches, scope.kind, nextSort, cache, now)
      : matches;
    setProjection({ order, through: entries.length });
  }

  function applyFilters(next: KeyFilters) {
    setFilters(next);
    resume();
    project(next, sort);
  }

  function applySort(next?: KeySort) {
    setSort(next);
    resume();
    project(filters, next);
  }

  function applyColumn(column: FieldColumn, enabled: boolean) {
    if (enabled) {
      onColumns([...chosen, column]);
      preview.resume();
    } else {
      onColumns(chosen.filter(({ id }) => id !== column.id));
      setValueFilters((current) => {
        const next = new Map(current);
        next.delete(column.id);
        return next;
      });
      if (valueSort?.column === column.id) setValueSort(undefined);
    }
  }

  function applyTableSort(next?: TableSort<string>) {
    if (next && !isKeyColumn(next.column)) {
      applySort(undefined);
      setValueSort(next);
      preview.resume();
    } else {
      setValueSort(undefined);
      applySort(next && isKeyColumn(next.column) ? { ...next, column: next.column } : undefined);
    }
  }

  const availableFields = new Map(chosen.filter(({ id }) => id !== previewColumn).map((field) => [field.id, field]));
  for (const [id, field] of preview.cache.fields) availableFields.set(id, field);
  const showColumn = (column: FieldColumn) => {
    const enabled = chosen.some(({ id }) => id === column.id);
    return <label key={column.id} className="keys-column-option">
      <input type="checkbox" checked={enabled} disabled={!enabled && column.id !== previewColumn
        && chosen.filter(({ id }) => id !== previewColumn).length >= fieldSelectionLimit}
        onChange={(event) => applyColumn(column, event.target.checked)} />
      <span>{column.title}</span>
    </label>;
  };

  return <DataTable label="Key table" active={active} columns={columns} rows={ordered}
    rowId={(entry) => entry.binary} selected={selected} onOpen={onOpen} onViewport={onViewport}
    metadataRevision={revision}
    cells={(entry) => {
      const metadata = tableDetail(entry, scope.kind, cache);
      const cells = [tableName(entry), entry.keyType ?? (metadata ? metadata.exists ? metadata.kind : 'Gone' : '—')];
      if (scope.kind !== 'hazelcast') {
        cells.push(metadata?.exists ? formatKeyTtl(metadata.ttl) : '—', metadata?.size != null ? formatByteSize(metadata.size) : '—');
      }
      for (const column of chosen) cells.push(previewLabel(preview.cache.records.get(entry.binary), column.id));
      return cells;
    }}
    copyCell={(entry, column) => {
      if (column === 'name') return keyCopy(entry, scope);
      if (isKeyColumn(column)) return;
      const record = preview.cache.records.get(entry.binary);
      const cell = record?.state === 'complete' ? previewCell(record, column) : undefined;
      if (!cell) return;
      const title = columns.find(({ id }) => id === column)?.title;
      return { label: `Copy value of ${title}${cell.kind === 'binary' ? ' as hex' : ''}`, read: () => {
        if (cell.kind === 'binary') return cell.text.slice(4);
        return column === previewColumn ? copyJsonText(cell.text) : cell.text;
      } };
    }}
    renderCell={(entry, column, text) => {
      if (column === 'name') return <span data-value-kind="field">{text}</span>;
      const metadata = tableDetail(entry, scope.kind, cache);
      if (column === 'type') {
        const kind = entry.keyType ?? (metadata?.exists ? metadata.kind : undefined);
        return kind ? <KeyTypeBadge type={kind} /> : text;
      }
      if (column === 'ttl' && metadata?.exists) return <KeyTtlText ttl={metadata.ttl} />;
      if (column === 'size' && metadata?.size != null) return <ColouredCell kind="number" text={text} />;
      if (isKeyColumn(column)) return text;
      const record = preview.cache.records.get(entry.binary);
      const cell = previewCell(record, column);
      if (!cell) return text ? <span className="value-cell-muted">{text}</span> : null;
      if (column === previewColumn && record?.state === 'prefix') {
        return <>Prefix · <ColouredCell kind={cell.kind} text={cell.text} />…</>;
      }
      if (column === previewColumn && record?.state === 'collection') {
        return <>Sample · <ColouredCell kind={cell.kind} text={cell.text} /></>;
      }
      return <ColouredCell kind={cell.kind} text={cell.text} />;
    }}
    hint={`Filters and sort apply to loaded keys only.${requirement > 0 ? ' Results update together when detail reading pauses or finishes.' : ''}`}
    sort={valueSort ?? sort} onSort={applyTableSort}
    isFiltered={(column) => isKeyColumn(column) ? !!filters[column] : valueFilters.has(column)}
    onClearFilters={() => { applyFilters({}); setValueFilters(new Map()); }}
    filter={(column, title, editorId, close) => isKeyColumn(column)
      ? <KeyFilterEditor key={column} id={editorId} column={column}
        title={title} filters={filters} types={column === 'type' ? availableTypes() : []} redis={scope.kind === 'redis'}
        onChange={applyFilters} onClose={close} />
      : <ValueFilterEditor key={column} id={editorId} title={title} numeric value={valueFilters.get(column)}
        onClose={close} onChange={(filter) => {
          const next = new Map(valueFilters);
          if (filter) { next.set(column, filter); preview.resume(); }
          else next.delete(column);
          setValueFilters(next);
          close();
        }} />}
    options={<>
      {previewsRequested && <div className="keys-table-options" aria-label="Value preview progress">
        <span role="status">{formatNumber(checked)} of {formatNumber(entries.length)} loaded keys checked
          {preview.running && ' · Reading values…'}
          {preview.paused && ' · Preview reading paused'}
          {preview.cache.counts.large > 0 && ` · ${formatNumber(preview.cache.counts.large)} skipped for size`}
          {preview.cache.counts.budget > 0 && ` · ${formatNumber(preview.cache.counts.budget)} skipped for memory limit`}
          {preview.cache.counts.unavailable > 0 && ` · ${formatNumber(preview.cache.counts.unavailable)} unavailable`}</span>
        {preview.running && <button type="button" className="btn" onClick={preview.stop}>Stop previews</button>}
        {preview.paused && <button type="button" className="btn" onClick={preview.resume}>Continue previews</button>}
      </div>}
      <details className="keys-columns">
        <summary>Columns</summary>
        <div className="keys-columns-menu">
          {showColumn(valueColumn)}
          <button type="button" className="btn" disabled={!entries.length || (discover && preview.running)}
            onClick={() => { setDiscover(true); preview.resume(); }}>Find JSON fields</button>
          {availableFields.size > 0 && <div role="group" aria-label="JSON fields">{[...availableFields.values()].map(showColumn)}</div>}
          {availableFields.size === 0 && checked > 0 && <p>No JSON object fields found.</p>}
          <p>Reads up to 1 KiB per value or four collection items. Keeps up to {formatByteSize(previewBudget)} of preview data,
            {' '}{fieldLimit} discovered fields and {fieldSelectionLimit} field columns.</p>
        </div>
      </details>
      {preview.error && <p className="error-banner" role="alert">{preview.error}</p>}
      {(anyFilter || pending > 0 || running) && <div className="keys-table-options" aria-label="Table results">
        <span role="status">{anyFilter ? `${formatNumber(ordered.length)} of ${formatNumber(entries.length)} loaded` : ''}
          {pending > 0 && `${anyFilter ? ' · ' : ''}${formatNumber(pending)} pending`}
          {running && ' · Reading details…'}</span>
        {running && <button type="button" className="btn" onClick={stop}>Stop details</button>}
        {!running && pending > 0 && <button type="button" className="btn" onClick={resume}>Continue details</button>}
      </div>}
      {(sweepError || error) && <p className="error-banner" role="alert">{sweepError || error}</p>}
      {anyFilter && ordered.length === 0 && <div className="keys-message">
        {pending || (valueSweep && checked < entries.length) ? 'No confirmed matches yet.' : 'No matches in the loaded keys.'}
        {hasMore && <> More keys are available. <button type="button" className="btn" onClick={onLoadMore}>Load more keys</button></>}
      </div>}
    </>} />;
}
