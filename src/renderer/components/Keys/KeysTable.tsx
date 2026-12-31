import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import type { KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { type KeyEntry } from './key-names.js';
import { detailRequirement, filterKeys, keyColumns, sortKeys, tableColumns, tableDetail, tableName, type KeyFilters, type KeySort } from './key-table.js';
import { KeyFilterEditor } from './KeyFilterEditor.js';
import { useKeyDetails } from './use-key-details.js';
import { formatKeyTtl } from './key-ttl.js';
import { formatByteSize, formatNumber } from '../../format-number.js';
import { DataTable } from './DataTable.js';

export function KeysTable({ id, scope, entries, binaryNameOrder, active, visible, selected, onOpen, foreground, hasMore, onLoadMore, refreshed }: {
  id: string; scope: KeyScope; entries: KeyEntry[]; binaryNameOrder?: KeyEntry[]; active: boolean; visible: boolean;
  selected?: string; onOpen(entry: KeyEntry): void; foreground: RefObject<number>; hasMore: boolean; onLoadMore(): void; refreshed?: { entry: KeyEntry };
}) {
  const [error, setError] = useState('');
  const [{ first, last, ready }, setViewport] = useState({ first: 0, last: 0, ready: false });
  const onViewport = useCallback((first: number, last: number, ready: boolean) => {
    setViewport({ first, last, ready });
  }, []);
  const [sort, setSort] = useState<KeySort>();
  const [filters, setFilters] = useState<KeyFilters>({});
  const [projection, setProjection] = useState<{ order: KeyEntry[]; through: number }>();
  const columns = tableColumns(scope.kind).map((id) => ({
    id, ...keyColumns[id],
    title: id === 'type' && scope.kind === 'hazelcast' ? 'Key type' : keyColumns[id].title,
    hint: id === 'size' ? scope.kind === 'redis' ? 'Estimated memory usage' : 'Snapshot item size' : undefined,
  }));
  const filtered = Object.keys(filters).length > 0;
  const requirement = detailRequirement(scope.kind, filters, sort);
  const { cache, sizes, revision, acceptVisible, running, pending, error: sweepError, stop, resume } =
    useKeyDetails(id, scope, entries, active && visible, requirement, foreground, () => project(filters, sort));
  const withNewKeys = useMemo(() => {
    if (!projection || projection.through === entries.length) return projection;
    const added = filterKeys(entries.slice(projection.through), scope.kind, filters, cache, sizes, Date.now());
    return { order: added.length ? projection.order.concat(added) : projection.order, through: entries.length };
  }, [entries, projection, scope.kind, filters, cache, sizes]);
  const ordered = withNewKeys?.order ?? entries;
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

  return <DataTable label="Key table" active={active} columns={columns} rows={ordered}
    rowId={(entry) => entry.binary} selected={selected} onOpen={onOpen} onViewport={onViewport}
    metadataRevision={revision}
    cells={(entry) => {
      const metadata = tableDetail(entry, scope.kind, cache);
      const cells = [tableName(entry), entry.keyType ?? (metadata ? metadata.exists ? metadata.kind : 'Gone' : '—')];
      if (scope.kind !== 'hazelcast') {
        cells.push(metadata?.exists ? formatKeyTtl(metadata.ttl) : '—', metadata?.size != null ? formatByteSize(metadata.size) : '—');
      }
      return cells;
    }}
    hint={`Filters and sort apply to loaded keys only.${requirement > 0 ? ' Results update together when detail reading pauses or finishes.' : ''}`}
    sort={sort} onSort={applySort} isFiltered={(column) => !!filters[column]} onClearFilters={() => applyFilters({})}
    filter={(column, title, editorId, close) => <KeyFilterEditor key={column} id={editorId} column={column}
      title={title} filters={filters} types={column === 'type' ? availableTypes() : []} redis={scope.kind === 'redis'}
      onChange={applyFilters} onClose={close} />}
    options={<>
      {(filtered || pending > 0 || running) && <div className="keys-table-options" aria-label="Table results">
        <span role="status">{filtered ? `${formatNumber(ordered.length)} of ${formatNumber(entries.length)} loaded` : ''}
          {pending > 0 && `${filtered ? ' · ' : ''}${formatNumber(pending)} pending`}
          {running && ' · Reading details…'}</span>
        {running && <button type="button" className="btn" onClick={stop}>Stop details</button>}
        {!running && pending > 0 && <button type="button" className="btn" onClick={resume}>Continue details</button>}
      </div>}
      {(sweepError || error) && <p className="error-banner" role="alert">{sweepError || error}</p>}
      {filtered && ordered.length === 0 && <div className="keys-message">
        {pending ? 'No confirmed matches yet.' : 'No matches in the loaded keys.'}
        {hasMore && <> More keys are available. <button type="button" className="btn" onClick={onLoadMore}>Load more keys</button></>}
      </div>}
    </>} />;
}
