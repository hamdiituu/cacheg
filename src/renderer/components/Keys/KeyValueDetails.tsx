import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  VALUE_COLLECTION_BYTES, VALUE_MAX_BYTES, VALUE_MAX_ROWS, VALUE_PREVIEW, VALUE_ROW_BYTES, VALUE_VIEWS,
  type KeyScope, type SingleValue, type ValuePage, type ValueView,
} from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { formatByteSize, formatNumber } from '../../format-number.js';
import { displayName, type KeyEntry } from './key-names.js';
import { formatKeyTtl } from './key-ttl.js';
import { ValueTable } from './ValueTable.js';
import { parseValueJson, valueJsonText, type JsonNode } from './value-json.js';
import { startValueRead } from './value-read.js';
import {
  collectionTable, decodeValueBytes, hexValue, jsonColumnsLimit, jsonTable, singleText, type ValueRow,
} from './value-table.js';

const previewLabel = formatByteSize(VALUE_PREVIEW);
const maxLabel = formatByteSize(VALUE_MAX_BYTES);
interface ValueState {
  metadata?: NonNullable<ValuePage['metadata']>;
  page?: ValuePage;
  rows: ValuePage['rows'];
  omitted: number;
}

export function KeyValueDetails({ id, scope, entry, foreground, view, onView, onClose }: {
  id: string; scope: KeyScope; entry: KeyEntry; foreground: RefObject<number>;
  view: ValueView; onView(view: ValueView): void; onClose(): void;
}) {
  const [state, setState] = useState<ValueState>({ rows: [], omitted: 0 });
  const [loading, setLoading] = useState(true);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<ValueRow>();
  const [request, setRequest] = useState<{ revision: number; full: boolean; expectedType?: string }>({ revision: 0, full: false });
  const read = useRef<ReturnType<typeof startValueRead>>(null);
  const bytes = btoa(entry.binary);
  useEffect(() => {
    foreground.current++;
    let priority = true;
    const release = () => { if (priority) { foreground.current--; priority = false; } };
    const session = startValueRead(id, { scope, name: bytes, full: request.full, expectedType: request.expectedType },
      (page) => setState((state) => ({
        page,
        metadata: page.status === 'missing' ? undefined
          : page.metadata ? { ...page.metadata, size: page.metadata.size ?? (page.metadata.kind === state.metadata?.kind ? state.metadata?.size ?? null : null) } : state.metadata,
        rows: page.status === 'ready' ? state.rows.concat(page.rows) : [],
        omitted: state.omitted + page.omitted,
      })),
      (error) => setError(errorMessage(error)),
      (loading) => { setLoading(loading); if (!loading) release(); });
    read.current = { next: session.next, stop: () => { session.stop(); release(); } };
    void session.next();
    return () => {
      session.stop();
      release();
      read.current = null;
    };
  }, [id, scope, bytes, foreground, request]);

  const { page } = state;
  const snapshot = !page && entry.snapshot;
  const metadata = state.metadata ?? (snapshot || undefined);
  const kind = metadata?.kind;
  const single = page?.status === 'ready' ? page.single : null;
  const text = useMemo(() => single ? singleText(single) : undefined, [single]);
  const json = useMemo(() => text === undefined || single?.truncated ? undefined : parseValueJson(text), [text, single?.truncated]);
  const collection = useMemo(() => kind ? collectionTable(kind, state.rows) : undefined, [kind, state.rows]);
  const table = useMemo(() => collection ?? (text !== undefined && json ? jsonTable(text, json) : undefined), [collection, text, json]);
  const largeName = entry.binary.length > 4096;
  const canLoad = (page?.status === 'large' || single?.truncated)
    && metadata?.size != null && metadata.size <= VALUE_MAX_BYTES && !request.full;

  function reload(full = false) {
    read.current?.stop();
    setState({ rows: [], omitted: 0 });
    setLoading(true);
    setStopped(false);
    setError('');
    setSelected(undefined);
    setRequest((request) => ({ revision: request.revision + 1, full, expectedType: kind ?? request.expectedType }));
  }

  return <section className="keys-details" aria-label="Key details">
    <div className="keys-value-header">
      <dl>
        <dt>Name</dt><dd><code>{displayName(entry, 0, largeName)}</code></dd>
        {entry.keyType && <><dt>Key type</dt><dd>{entry.keyType}</dd></>}
        {metadata?.exists && <>
          <dt>Type</dt><dd>{metadata.kind}</dd>
          <dt>TTL</dt><dd>{formatKeyTtl(metadata.ttl)}</dd>
          <dt>Size</dt><dd>{metadata.size === null ? '—' : `${formatByteSize(metadata.size, true)} · ${metadata.sizeKind}`}</dd>
        </>}
        {single?.typeId !== undefined && !kind?.startsWith('Raw bytes') &&
          <><dt>Serialization type ID</dt><dd>{single.typeId}</dd></>}
        {page?.single?.flags !== undefined && <><dt>Client flags</dt><dd>{page.single.flags}</dd></>}
      </dl>
      <div className="keys-value-actions">
        <button className="btn" type="button" onClick={() => reload()}>Reload value</button>
        <button className="btn" type="button" onClick={onClose}>Close details</button>
      </div>
    </div>
    <details open={largeName || undefined}>
      <summary>Exact bytes (Base64)</summary>
      <textarea className="form-input" aria-label="Exact bytes (Base64)" readOnly value={bytes} rows={largeName ? 3 : 1} />
    </details>
    <details className="keys-value-limits">
      <summary>Read limits</summary>
      <p>Automatic value reads are limited to {previewLabel}. Full reads are limited to {maxLabel}.</p>
      {scope.kind === 'redis' && <p>Collections keep up to {formatNumber(VALUE_MAX_ROWS)} rows or
        {' '}{formatByteSize(VALUE_COLLECTION_BYTES)} of data. Each row can show up to {formatByteSize(VALUE_ROW_BYTES)}.</p>}
    </details>
    {snapshot && <p className="keys-message">Metadata from the snapshot.</p>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {page?.single?.flags && page.single.flags !== '0' ? <p className="keys-message">Non-zero client flags may indicate compression or serialization. Hex shows the stored bytes.</p> : null}
    {page?.status === 'missing' && <p role="status">This key is no longer present. It may have expired or been deleted.</p>}
    {page?.status === 'changed' && <p role="status">This key changed type. Reload to read the new value.</p>}
    {page?.status === 'unsupported' && <p role="status">This type cannot be shown yet.</p>}
    {page?.status === 'large' && <p role="status">
      {metadata?.size != null && formatByteSize(metadata.size, true)} value exceeds the {previewLabel} automatic read limit.
      {metadata?.size != null && metadata.size > VALUE_MAX_BYTES ? ` The maximum is ${maxLabel}.` : ''}
    </p>}
    {single?.truncated && <p role="status">Showing a prefix of the {formatByteSize(metadata?.size ?? 0, true)} value. Full reads are limited to {maxLabel}.</p>}
    {table?.limited && <p role="status">JSON table limited to {formatNumber(VALUE_MAX_ROWS)} rows and {jsonColumnsLimit} columns.
      The Plain view shows the original fields.</p>}
    {canLoad && <button className="btn" type="button" onClick={() => reload(true)}>Load full value</button>}
    {loading && !page && <p role="status">Reading value…</p>}
    {((loading && !page) || collection) && <div className="keys-value-actions">
      {collection && <span role="status">{formatNumber(state.rows.length)}{page?.total != null ? ` of ${formatNumber(page.total)}` : ''} items loaded
        {loading && ' · Reading…'}{stopped && ' · Value read stopped.'}</span>}
      {page?.hasMore && !loading && !stopped && !error && <button className="btn" type="button" onClick={() => void read.current?.next()}>Load more</button>}
      {(loading || page?.hasMore) && !stopped && !error && <button className="btn" type="button" onClick={() => {
        read.current?.stop();
        setStopped(true);
        setLoading(false);
        if (!page) setState({ rows: [], omitted: 0 });
      }}>Stop</button>}
    </div>}
    {stopped && !page && <p role="status">Value read stopped.</p>}
    {page?.capped && <p role="status">Read limit reached. Kept completed rows. Limits are {formatNumber(VALUE_MAX_ROWS)} rows and
      {' '}{formatByteSize(VALUE_COLLECTION_BYTES)} per collection or server reply.</p>}
    {state.omitted > 0 && <p role="status">{formatNumber(state.omitted)} rows contain omitted data.
      The per-row display limit is {formatByteSize(VALUE_ROW_BYTES)}.</p>}
    {table && <div role="group" aria-label="Value view" className="keys-view-switch">
      {VALUE_VIEWS.map((option) => <button key={option} className="btn" type="button" aria-pressed={view === option}
        onClick={() => onView(option)}>{option === 'plain' ? 'Plain' : 'Table'}</button>)}
    </div>}
    {table && <ValueTable key={request.revision} active={view === 'table'} table={table} selected={selected?.id} onOpen={setSelected} />}
    {(!table || view === 'plain') && single && <SingleViewer key={request.revision} value={single} text={text} json={json} />}
    {collection && view === 'plain' && <PlainRows rows={collection.rows} selected={selected?.id} onOpen={setSelected} />}
    {selected && <section className="keys-value-item" aria-label="Selected item">
      <div className="keys-value-actions">
        <strong>Selected item</strong>
        <button className="btn btn-quiet" type="button" onClick={() => setSelected(undefined)}>Close item</button>
      </div>
      <pre tabIndex={0}>{selected.details()}</pre>
    </section>}
  </section>;
}

type Format = 'text' | 'json' | 'hex';
function SingleViewer({ value, text, json }: { value: SingleValue; text?: string; json?: JsonNode }) {
  const [chosen, choose] = useState<Format>();
  const format = chosen ?? (json ? 'json' : text !== undefined ? 'text' : 'hex');
  const content = useMemo(() => {
    if (format === 'hex') return hexValue(decodeValueBytes(value.bytes).bytes);
    if (format === 'json' && json && text !== undefined) return valueJsonText(text, json);
    return text;
  }, [format, value.bytes, text, json]);
  return <>
    <div className="keys-view-switch" role="group" aria-label="Value format">
      {text !== undefined && <button className="btn" type="button" aria-pressed={format === 'text'} onClick={() => choose('text')}>Text</button>}
      {json && <button className="btn" type="button" aria-pressed={format === 'json'} onClick={() => choose('json')}>JSON</button>}
      <button className="btn" type="button" aria-pressed={format === 'hex'} onClick={() => choose('hex')}>Hex</button>
    </div>
    {content === undefined && <p role="status">Formatted JSON exceeds the display limit. Showing the original text.</p>}
    <pre className="keys-value-content" aria-label={`${format.toUpperCase()} value`} tabIndex={0}>{content ?? text}</pre>
  </>;
}

const plainRowHeight = 28;
function PlainRows({ rows, selected, onOpen }: { rows: ValueRow[]; selected?: string; onOpen(row: ValueRow): void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, height: 0 });
  useEffect(() => {
    const element = viewport.current!;
    const resize = new ResizeObserver(() => setBox({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, []);
  const start = Math.max(0, Math.floor(box.top / plainRowHeight) - 6);
  const end = Math.min(rows.length, Math.ceil((box.top + box.height) / plainRowHeight) + 6);
  return <div className="keys-value-plain keys-viewport" role="group" aria-label="Plain value items" ref={viewport}
    onScroll={(event) => setBox({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}>
    <div style={{ height: rows.length * plainRowHeight, position: 'relative' }}>
      {rows.slice(start, end).map((row, index) => <button key={row.id} type="button" className="row-button keys-row"
        aria-pressed={row.id === selected} style={{ top: (start + index) * plainRowHeight, height: plainRowHeight }}
        onClick={() => onOpen(row)}>{[...row.columns.values()].join(' · ') || 'Empty item'}</button>)}
    </div>
  </div>;
}
