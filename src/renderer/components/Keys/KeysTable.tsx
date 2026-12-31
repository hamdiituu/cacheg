import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { type KeyEntry } from './key-names.js';
import { detailRequirement, filterKeys, keyColumns, sortKeys, tableColumns, tableDetail, tableName, type KeyColumn, type KeyFilters, type KeySort } from './key-table.js';
import { KeyFilterEditor } from './KeyFilterEditor.js';
import { useKeyDetails } from './use-key-details.js';
import { formatKeyTtl } from './key-ttl.js';
import { formatByteSize, formatNumber } from '../../format-number.js';

const rowHeight = 28;
const headerHeight = 32;
const overscan = 8;
const minWidth = 88;
const maxWidth = 960;

export function KeysTable({ id, scope, entries, binaryNameOrder, active, visible, selected, onOpen, foreground, hasMore, onLoadMore }: {
  id: string; scope: KeyScope; entries: KeyEntry[]; binaryNameOrder?: KeyEntry[]; active: boolean; visible: boolean;
  selected?: string; onOpen(entry: KeyEntry): void; foreground: RefObject<number>; hasMore: boolean; onLoadMore(): void;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const resizeStart = useRef({ x: 0, width: 0 });
  const [error, setError] = useState('');
  const [box, setBox] = useState({ top: 0, height: 0 });
  const [focus, setFocus] = useState<string>();
  const [widths, setWidths] = useState<Partial<Record<KeyColumn, number>>>({});
  const [sort, setSort] = useState<KeySort>();
  const [filters, setFilters] = useState<KeyFilters>({});
  const [editor, setEditor] = useState<KeyColumn>();
  const editorButton = useRef<HTMLButtonElement | null>(null);
  const [projection, setProjection] = useState<{ order: KeyEntry[]; through: number }>();
  const columns = tableColumns(scope.kind);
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

  const types = useMemo(() => {
    if (editor !== 'type') return [];
    const known = new Set<string>();
    if (scope.kind === 'redis') {
      for (const detail of cache.values()) if (detail.exists) known.add(detail.kind);
    } else {
      for (const entry of entries) {
        const type = entry.keyType ?? entry.snapshot?.kind;
        if (type) known.add(type);
      }
    }
    return [...known];
  }, [editor, scope.kind, cache, entries]);
  const first = Math.min(Math.floor(box.top / rowHeight), Math.max(0, ordered.length - 1));
  const last = Math.min(ordered.length, Math.max(first, Math.ceil((box.top + box.height - headerHeight) / rowHeight)));
  const hasViewport = box.height > headerHeight;
  const start = Math.max(0, first - overscan);
  const end = Math.min(ordered.length, last + overscan);
  const shown = active ? ordered.slice(start, end) : [];
  const tabStop = shown.some((entry) => entry.binary === focus) ? focus : ordered[first]?.binary;

  function updateBox(element: HTMLDivElement) {
    const top = element.scrollTop;
    const height = element.clientHeight;
    setBox((previous) => previous.top === top && previous.height === height ? previous : { top, height });
  }

  useEffect(() => {
    if (!active) return;
    const element = scroll.current!;
    const observer = new ResizeObserver(() => updateBox(element));
    observer.observe(element);
    updateBox(element);
    return () => observer.disconnect();
  }, [active]);

  const previousOrder = useRef(ordered);
  useLayoutEffect(() => {
    const old = previousOrder.current;
    previousOrder.current = ordered;
    if (!active || old === ordered || !scroll.current?.scrollTop) return;
    const element = scroll.current;
    const top = element.scrollTop;
    const index = Math.floor(top / rowHeight);
    const anchor = old[index];
    const next = anchor ? ordered.indexOf(anchor) : -1;
    if (next >= 0 && next !== index) {
      element.scrollTop = top + (next - index) * rowHeight;
      updateBox(element);
    }
  }, [active, ordered]);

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
    if (!active || !visible || scope.kind !== 'redis' || !hasViewport || (filtered && !requirement)) return;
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
  }, [active, visible, scope.kind, entries, first, last, hasViewport, filtered, requirement, foreground]);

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

  function closeEditor() {
    setEditor(undefined);
    editorButton.current?.focus();
  }

  function width(column: KeyColumn) {
    return widths[column] ?? keyColumns[column].width;
  }

  function resize(column: KeyColumn, value: number) {
    setWidths((previous) => ({ ...previous, [column]: Math.max(minWidth, Math.min(maxWidth, value)) }));
  }

  function move(index: number) {
    const entry = ordered[index];
    if (!entry) return;
    const element = scroll.current!;
    const top = index * rowHeight;
    const bottom = headerHeight + top + rowHeight;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight;
    updateBox(element);
    setFocus(entry.binary);
    window.requestAnimationFrame(() => element.querySelector<HTMLButtonElement>(`[data-table-key-index="${index}"]`)?.focus());
  }

  const spacer = (count: number) => count > 0 && <tr aria-hidden="true" className="keys-table-spacer">
    <td colSpan={columns.length} style={{ height: count * rowHeight }} />
  </tr>;

  return <div className="keys-table-panel" hidden={!active}>
    <div className="keys-table-options">
      <p id={`keys-sort-${id}`}>Filters and sort apply to loaded keys only.
        {requirement > 0 && ' Results update together when detail reading pauses or finishes.'}</p>
      {filtered && <button type="button" className="btn btn-quiet" onClick={() => {
        applyFilters({});
        closeEditor();
      }}>Clear all filters</button>}
      {sort && <button type="button" className="btn btn-quiet" onClick={() => applySort()}>Clear sort</button>}
    </div>
    {editor && <KeyFilterEditor key={editor} id={`keys-filter-${id}`} column={editor}
      title={editor === 'type' && scope.kind === 'hazelcast' ? 'Key type' : keyColumns[editor].title}
      filters={filters} types={types}
      redis={scope.kind === 'redis'} onChange={applyFilters} onClose={closeEditor} />}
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
    <div ref={scroll} className="keys-viewport keys-table-scroll" onScroll={(event) => updateBox(event.currentTarget)}>
      <table aria-label="Key table" aria-describedby={`keys-sort-${id}`} aria-rowcount={ordered.length + 1} data-metadata-revision={revision}
        style={{ width: columns.reduce((sum, column) => sum + width(column), 0) }}>
        <colgroup>{columns.map((column) => <col key={column} style={{ width: width(column) }} />)}</colgroup>
        <thead><tr aria-rowindex={1}>
          {columns.map((column) => {
            const title = column === 'type' && scope.kind === 'hazelcast' ? 'Key type' : keyColumns[column].title;
            const direction = sort?.column === column ? sort.direction : undefined;
            return <th key={column} scope="col" aria-sort={direction}>
              <button type="button" className="keys-sort-button"
                title={column === 'size' ? scope.kind === 'redis' ? 'Estimated memory usage' : 'Snapshot item size' : undefined}
                onClick={() => applySort({
                column, direction: direction === 'ascending' ? 'descending' : 'ascending',
              })}>{title}{direction && <span aria-hidden="true">{direction === 'ascending' ? ' ↑' : ' ↓'}</span>}</button>
              <button type="button" className="keys-filter-button" aria-label={`Filter ${title}${filters[column] ? ' (active)' : ''}`}
                aria-expanded={editor === column} aria-controls={editor === column ? `keys-filter-${id}` : undefined}
                data-active={!!filters[column]} title={`Filter ${title}`} onClick={(event) => {
                  editorButton.current = event.currentTarget;
                  if (editor === column) closeEditor();
                  else setEditor(column);
                }}>
                <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor">
                  <path d="M2 3h12L9.5 8v4l-3 1V8z" />
                </svg>
              </button>
              <span role="separator" aria-orientation="vertical" aria-label={`Resize ${title} column`}
                aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width(column)} tabIndex={0}
                className="keys-column-resize" onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  resizeStart.current = { x: event.clientX, width: width(column) };
                  event.currentTarget.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    resize(column, resizeStart.current.width + event.clientX - resizeStart.current.x);
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                  event.preventDefault();
                  resize(column, width(column) + (event.key === 'ArrowLeft' ? -16 : 16));
                }} />
            </th>;
          })}
        </tr></thead>
        <tbody>
          {spacer(start)}
          {shown.map((entry, index) => {
            const metadata = tableDetail(entry, scope.kind, cache);
            const absolute = start + index;
            const name = tableName(entry);
            return <tr key={entry.binary} aria-rowindex={absolute + 2} data-selected={entry.binary === selected}
              onClick={() => onOpen(entry)}>
              <th scope="row" title={name}>
                <button type="button" className="keys-name-button" aria-pressed={entry.binary === selected}
                  data-table-key-index={absolute} tabIndex={tabStop === entry.binary ? 0 : -1}
                  onFocus={() => setFocus(entry.binary)}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') move(absolute + 1);
                    else if (event.key === 'ArrowUp') move(absolute - 1);
                    else if (event.key === 'Home') move(0);
                    else if (event.key === 'End') move(ordered.length - 1);
                    else return;
                    event.preventDefault();
                  }}>{name}</button>
              </th>
              <td>{entry.keyType ?? (metadata ? metadata.exists ? metadata.kind : 'Gone' : '—')}</td>
              {scope.kind !== 'hazelcast' && <>
                <td>{metadata?.exists ? formatKeyTtl(metadata.ttl) : '—'}</td>
                <td>{metadata?.size != null ? formatByteSize(metadata.size) : '—'}</td>
              </>}
            </tr>;
          })}
          {spacer(Math.max(0, ordered.length - end))}
        </tbody>
      </table>
    </div>
  </div>;
}
