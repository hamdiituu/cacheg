import { useScrollMemory } from '../../use-scroll-memory.js';
import { CopyButton } from '../Common/CopyButton.js';
import { keyCopy, singleCopy } from './copy-value.js';
import { SelectedValueParts } from './SelectedValueParts.js';
import { findSelection, rememberSelection, type ValueViewMemory } from './value-view-memory.js';
import { virtualWindow } from '../../virtual-window.js';
import { Suspense, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  VALUE_COLLECTION_BYTES, VALUE_MAX_BYTES, VALUE_MAX_ROWS, VALUE_PREVIEW, VALUE_ROW_BYTES, VALUE_VIEWS,
  type EncodedValue, type KeyScope, type KeyWrite, type SingleValue, type ValueCell, type ValuePage, type ValueView,
} from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { formatByteSize, formatNumber } from '../../format-number.js';
import { displayName, type KeyEntry } from './key-names.js';
import type { TableColumn } from './DataTable.js';
import { KeyTypeBadge, KeyTtlText } from './KeyColours.js';
import { JsonTokens, longLineMessage } from './JsonSyntax.js';
import { LargeValueText, loadLargeValueText } from './large-value.js';
import { hasUncolouredLine, jsonColours } from './json-syntax.js';
import { localExpiry } from './key-ttl.js';
import { ValueTable } from './ValueTable.js';
import { parseValueJson, valueJsonText, type JsonNode } from './value-json.js';
import { canLeaveValueTabs, hasValueDraft, registerValueDraft } from './value-drafts.js';
import { editableKind, initialValue, textValue } from './value-edit.js';
import { ConfirmKeyWrite, ValueEditor, type EditMode } from './ValueEditor.js';
import { startValueRead } from './value-read.js';
import { observeKeyMetadata, onKeyChange, publishKeyChange, scopeKey } from '../../stores/key-listings.js';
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

export function KeyValueDetails({ id, tabId, connection, readOnly, connectedAt, scope, entry, foreground, view, onView, onClose, onWritten, deleteRequested, onDeleteHandled, memory }: {
  id: string; tabId: string; connection: string; readOnly: boolean; connectedAt?: number; scope: KeyScope; entry: KeyEntry; foreground: RefObject<number>;
  view: ValueView; onView(view: ValueView): void; onClose(): void;
  memory?: ValueViewMemory;
  onWritten?(entry: KeyEntry): void; deleteRequested?: boolean; onDeleteHandled?(): void;
}) {
  const [state, setState] = useState<ValueState>({ rows: [], omitted: 0 });
  const [loading, setLoading] = useState(true);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState('');
  const [selection, setSelection] = useState(() => memory?.selection);
  const [restoreRows, setRestoreRows] = useState(() => memory?.rows ?? 0);
  function select(row?: ValueRow) {
    const selection = row && rememberSelection(row);
    if (memory) memory.selection = selection;
    setSelection(selection);
  }
  const [draft, setDraft] = useState<{ mode: EditMode; kind: NonNullable<ReturnType<typeof editableKind>>; target?: ValueCell[]; single?: EncodedValue }>();
  const [writeError, setWriteError] = useState<{ message: string; category?: string }>();
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [chosenFormat, chooseFormat] = useState<Format | undefined>(() => memory?.format);
  const [deleteTarget, setDeleteTarget] = useState<{ title: string; label: string; row?: string }>();
  useLayoutEffect(() => saving && !draft ? registerValueDraft(id, tabId, true, false, () => {}) : undefined, [draft, id, tabId, saving]);
  const [request, setRequest] = useState<{ revision: number; full: boolean; expectedType?: string }>(() => ({ revision: 0, full: memory?.full ?? false }));
  const read = useRef<ReturnType<typeof startValueRead>>(null);
  const bytes = btoa(entry.binary);
  const currentEntry = useEffectEvent(() => entry);
  useEffect(() => {
    if (connectedAt === undefined) return;
    foreground.current++;
    let priority = true;
    const release = () => { if (priority) { foreground.current--; priority = false; } };
    let first = true;
    const session = startValueRead(id, { scope, name: bytes, full: request.full, expectedType: request.expectedType },
      (page) => {
        const key = currentEntry();
        if (first && (page.metadata || page.status === 'missing')) observeKeyMetadata(id, scope, key, page.metadata);
        const opening = first;
        first = false;
        setState((state) => ({
        page,
        metadata: page.status === 'missing' ? undefined
          : page.metadata ? { ...page.metadata, size: page.metadata.size ?? (page.metadata.kind === state.metadata?.kind ? state.metadata?.size ?? null : null) } : state.metadata,
        rows: page.status === 'ready' ? (opening ? page.rows : state.rows.concat(page.rows)) : [],
        omitted: (opening ? 0 : state.omitted) + page.omitted,
      })); },
      (error) => setError(errorMessage(error)),
      (loading) => { setLoading(loading); if (!loading) release(); });
    read.current = { token: session.token, next: session.next, stop: () => { session.stop(); release(); } };
    void session.next();
    return () => {
      session.stop();
      release();
      read.current = null;
    };
  }, [id, scope, bytes, foreground, request, connectedAt]);

  const { page } = state;
  const snapshot = !page && entry.snapshot;
  const metadata = state.metadata ?? (snapshot || undefined);
  const kind = metadata?.kind;
  const single = page?.status === 'ready' ? page.single : null;
  const text = useMemo(() => single ? singleText(single) : undefined, [single]);
  const json = useMemo(() => text === undefined || single?.truncated ? undefined : parseValueJson(text), [text, single?.truncated]);
  const jsonPrefix = !!single?.truncated && text !== undefined && /^\s*(?:\{|\[)/.test(text);
  const format = chosenFormat ?? (json || jsonPrefix ? 'json' : text !== undefined ? 'text' : 'hex');
  useEffect(() => {
    if (jsonPrefix) void loadLargeValueText().catch(() => {});
  }, [jsonPrefix]);
  const collection = useMemo(() => kind ? collectionTable(kind, state.rows) : undefined, [kind, state.rows]);
  const table = useMemo(() => collection ?? (text !== undefined && json ? jsonTable(text, json) : undefined), [collection, text, json]);
  const selected = useMemo(() => findSelection(table?.rows ?? [], selection), [table, selection]);
  const restorePending = state.rows.length < restoreRows && !stopped && !error && !!page?.hasMore;
  useEffect(() => {
    if (memory && state.rows.length) memory.rows = Math.max(memory.rows, state.rows.length);
    if (restorePending && !loading) void read.current?.next();
  }, [memory, state.rows.length, restorePending, loading]);
  const largeName = entry.binary.length > 4096;
  const canLoad = (page?.status === 'large' || single?.truncated)
    && metadata?.size != null && metadata.size <= VALUE_MAX_BYTES && !request.full;

  function reload(full = false, preserveDraft = false) {
    if (!preserveDraft) {
      setDraft(undefined);
      setReview(false);
      setWriteError(undefined);
    }
    if (connectedAt === undefined) return;
    onWritten?.(entry);
    read.current?.stop();
    setState({ rows: [], omitted: 0 });
    setLoading(true);
    setStopped(false);
    setError('');
    select();
    chooseFormat(undefined);
    setRestoreRows(0);
    if (memory) {
      memory.rows = 0;
      memory.full = full;
      memory.format = undefined;
      memory.table = { scroll: { top: 0 } };
      memory.plain = { top: 0 };
    }
    setRequest((request) => ({ revision: request.revision + 1, full, expectedType: kind ?? request.expectedType }));
  }

  const editable = editableKind(scope, kind);
  const canWrite = !readOnly && connectedAt !== undefined && !!page?.writable && !loading && !stopped && !!editable;
  const selectedCells = selected && collection ? state.rows[Number(selected.id)] : undefined;
  const target = draft?.target?.[0];
  const targetIndex = target && state.rows.findIndex((row) => row[0]?.kind === target.kind && row[0]?.value === target.value);
  const targetMissing = !!target && (targetIndex === undefined || targetIndex < 0);
  const name = displayName(entry, 0, largeName);
  const valueCopy = !draft && single && (!table || view === 'plain') ? singleCopy(single, text) : undefined;
  const ttl = metadata?.ttl;
  const when = ttl && 'millis' in ttl && typeof ttl.millis === 'number' ? new Date(ttl.millis) : undefined;
  const deadline = ttl && 'millis' in ttl ? localExpiry(ttl.millis) : undefined;
  const lockedReason = page?.hasMore ? 'Load all items to enable editing.'
    : page?.capped || state.omitted ? 'The read limit prevents editing this collection.'
    : stopped ? 'Reload the value to enable editing.'
    : page?.status === 'ready' && !page.writable && !single?.truncated ? (page.writeBlocked ?? 'The server did not provide a write guard for this value.')
    : undefined;

  const refreshChanged = useEffectEvent(() => {
    if (!hasValueDraft(tabId)) reload();
  });
  useEffect(() => onKeyChange((change) => {
    if (change.source !== tabId && change.id === id && scopeKey(change.scope) === scopeKey(scope) && btoa(change.entry.binary) === bytes) {
      refreshChanged();
    }
  }), [id, scope, bytes, tabId]);

  useEffect(() => {
    if (!deleteRequested || (loading && !error)) return;
    onDeleteHandled?.();
    if (canWrite && !hasValueDraft(tabId)) setDeleteTarget({ title: 'Delete key', label: '' });
  }, [deleteRequested, loading, error, onDeleteHandled, canWrite, tabId]);

  const discard = async (next: () => void) => { if (await canLeaveValueTabs([tabId])) next(); };
  function begin(mode: EditMode, cells?: ValueCell[]) {
    setWriteError(undefined);
    setReview(false);
    const initial = single && (text !== undefined && json && (scope.kind !== 'hazelcast' || editable === 'json' || editable === 'string')
      ? { format: 'json' as const, text }
      : scope.kind === 'hazelcast' && text !== undefined ? textValue(text, false)
        : initialValue({ kind: 'bytes', value: single.bytes }));
    if (editable) setDraft({ mode, kind: editable, target: cells, single: initial || undefined });
  }

  async function write(input: KeyWrite) {
    const token = read.current?.token;
    if (!token || !canWrite || saving) return;
    setSaving(true);
    setWriteError(undefined);
    try {
      await window.cacheg.keys.write(id, token, input);
      const removed = input.action === 'delete';
      publishKeyChange({ id, scope, entry, removed, source: tabId }, removed ? null : undefined);
      setDraft(undefined);
      setReview(false);
      reload(request.full);
    } catch (cause) {
      const category = cause && typeof cause === 'object' && 'category' in cause ? String(cause.category) : undefined;
      setWriteError({ message: errorMessage(cause), category });
      setReview(false);
    } finally {
      setSaving(false);
    }
  }

  return <section className="keys-details" aria-label="Key details">
    <header className="keys-value-header">
      <div className="keys-value-heading">
        <div className="copy-cell" data-copy-active="true"><code title={name}>{name}</code><CopyButton action={keyCopy(entry, scope)} /></div>
        <div className="keys-value-actions">
          {canWrite && !writeError && !draft && <>
            {!collection && <button className="btn" type="button" onClick={() => begin('save')}>Edit value</button>}
            {collection && <button className="btn" type="button" onClick={() => begin('addItem')}>{kind === 'stream' ? 'Add entry' : 'Add item'}</button>}
            <button className="btn" type="button" onClick={() => begin('ttl')}>Edit TTL</button>
            <button className="btn" type="button" onClick={() => setDeleteTarget({ title: 'Delete key', label: '' })}>Delete key</button>
          </>}
          <button className="btn" type="button" disabled={saving || connectedAt === undefined}
            onClick={() => void discard(() => reload())}>Reload value</button>
          <button className="btn" type="button" disabled={saving} onClick={() => void discard(onClose)}>Close details</button>
        </div>
      </div>
      <div className="keys-value-heading keys-value-meta">
        <div className="keys-value-actions">
          {readOnly && <span>Read-only connection</span>}
          {entry.keyType && <span title="Key type">{entry.keyType}</span>}
          {metadata?.exists && <>
            <KeyTypeBadge type={metadata.kind} />
            {ttl && <KeyTtlText ttl={ttl}>{deadline && <> · {ttl.state === 'estimatedAt' && 'about '}<time dateTime={when && Number.isFinite(when.getTime()) ? when.toISOString() : undefined}>{deadline}</time></>}</KeyTtlText>}
            <span>{metadata.size === null ? '—' : `${formatByteSize(metadata.size, true)} · ${metadata.sizeKind}`}</span>
          </>}
          {single?.typeId !== undefined && !kind?.startsWith('Raw bytes') && <span>Type ID {single.typeId}</span>}
          {page?.single?.flags !== undefined && <span>Client flags <span>{page.single.flags}</span></span>}
        </div>
        <div className="keys-value-actions">
          {!draft && table && <div role="group" aria-label="Value view" className="keys-view-switch">
            {VALUE_VIEWS.map((option) => <button key={option} className="btn" type="button" aria-pressed={view === option}
              onClick={() => onView(option)}>{option === 'plain' ? 'Plain' : 'Table'}</button>)}
          </div>}
          {!draft && (!table || view === 'plain') && single && <FormatSwitch format={format} choose={(format) => {
            if (memory) memory.format = format;
            chooseFormat(format);
          }} text={text} json={!!json || jsonPrefix} />}
          {valueCopy && <CopyButton action={valueCopy} />}
          <details className="keys-value-disclosure">
            <summary>Exact bytes (Base64)</summary>
            <div><textarea className="form-input" aria-label="Exact bytes (Base64)" readOnly value={bytes} rows={3} /></div>
          </details>
          <details className="keys-value-disclosure keys-value-limits">
            <summary>Read limits</summary>
            <div><p>Automatic value reads are limited to {previewLabel}. Full reads are limited to {maxLabel}.</p>
            {scope.kind === 'redis' && <p>Collections keep up to {formatNumber(VALUE_MAX_ROWS)} rows or
              {' '}{formatByteSize(VALUE_COLLECTION_BYTES)} of data. Each row can show up to {formatByteSize(VALUE_ROW_BYTES)}.</p>}</div>
          </details>
        </div>
      </div>
    </header>
    {draft && <ValueEditor id={id} tabId={tabId} scope={scope} currentTtl={ttl} mode={draft.mode} kind={draft.kind} cells={draft.target} single={draft.single}
      busy={saving} disabled={!canWrite || editable !== draft.kind || targetMissing || !!writeError} overwrite={review}
      onSave={(input) => void write({ ...input, target: targetIndex === undefined ? undefined : String(targetIndex) })}
      onDiscard={() => { setDraft(undefined); setReview(false); }}
      onCancel={() => void discard(() => { setDraft(undefined); setReview(false); })} />}
    {writeError && <div className="keys-value-actions">
      <p className="error-banner" role="alert">{writeError.message}</p>
      <button className="btn" type="button" disabled={connectedAt === undefined}
        onClick={() => void discard(() => reload(request.full))}>Reload server value</button>
      {draft && <button className="btn" type="button" disabled={connectedAt === undefined}
        onClick={() => { setWriteError(undefined); setReview(true); reload(true, true); }}>Review server value and keep draft</button>}
    </div>}
    {review && !loading && error && <button className="btn" type="button" disabled={connectedAt === undefined}
      onClick={() => reload(true, true)}>Retry snapshot review</button>}
    {review && !loading && !error && <p role="status">{targetMissing
      ? 'The selected item is no longer present.'
      : 'The server snapshot is displayed below. Overwrite applies your draft to this snapshot if it still matches.'}</p>}
    {review && !loading && target && targetIndex !== undefined && targetIndex >= 0 && collection?.rows[targetIndex] &&
      <pre className="keys-review-item" aria-label="Current server item">{collection.rows[targetIndex].details()}</pre>}
    {deleteTarget && editable && <ConfirmKeyWrite title={deleteTarget.title} confirm="Delete"
      message={`Delete ${deleteTarget.label ? `${deleteTarget.label} in key` : 'key'} ${name} on ${connection}?`}
      onCancel={() => setDeleteTarget(undefined)} onConfirm={() => {
        setDeleteTarget(undefined);
        void write({ action: deleteTarget.row === undefined ? 'delete' : 'deleteItem', kind: editable, target: deleteTarget.row });
      }} />}
    {!readOnly && page?.status === 'ready' && !editable && <p className="keys-write-note">This value type is read-only.</p>}
    {!readOnly && scope.kind === 'memcached' && !draft && metadata?.ttl.state === 'estimatedAt'
      && <p className="keys-write-note">The server only supplied a relative estimate for expiry. Saving requires an exact expiry.</p>}
    {!readOnly && editable && lockedReason && <p className="keys-write-note" role="status">{lockedReason}</p>}
    {snapshot && <p className="keys-message">Metadata from the snapshot.</p>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {page?.single?.flags && page.single.flags !== '0' ? <p className="keys-message">Non-zero client flags may indicate compression or serialization. Hex shows the stored bytes.</p> : null}
    {page?.status === 'missing' && <p role="status">This key is no longer present. It may have expired or been deleted.</p>}
    {page?.status === 'changed' && <p role="status">This key changed type. Reload to read the new value.</p>}
    {page?.status === 'unsupported' && <p role="status">CacheG cannot show or edit this type yet.</p>}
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
    {!draft && table && <ValueTable key={request.revision} active={view === 'table'} table={table} selected={selected?.id} onOpen={select} memory={memory?.table} restorePending={restorePending} />}
    {!draft && (!table || view === 'plain') && single && <SingleViewer value={single} text={text} json={json} format={format} />}
    {draft && review && single && <pre className="keys-review-item" aria-label="Current server value">{text ?? hexValue(decodeValueBytes(single.bytes).bytes)}</pre>}
    {!draft && collection && view === 'plain' && <PlainRows columns={collection.columns} rows={collection.rows} selected={selected?.id} onOpen={select} memory={memory?.plain} restorePending={restorePending} />}
    {!draft && selected && <section className="keys-value-item" aria-label="Selected item">
      <div className="keys-value-actions">
        <strong>Selected item</strong>
        {canWrite && !writeError && selectedCells && !draft && kind !== 'stream' && <>
          <button className="btn" type="button" onClick={() => begin('saveItem', selectedCells)}>Edit item</button>
          <button className="btn" type="button" onClick={() => setDeleteTarget({ title: 'Delete item', row: selected.id,
            label: `${kind === 'hash' ? 'field' : kind === 'list' ? 'list item at index' : 'member'} ${selected.columnValue('0') ?? ''}` })}>Delete item</button>
        </>}
        <button className="btn btn-quiet" type="button" onClick={() => select()}>Close item</button>
      </div>
      <SelectedValueParts key={selected.id} row={selected} />
    </section>}
  </section>;
}

type Format = 'text' | 'json' | 'hex';
function FormatSwitch({ format, choose, text, json }: { format: Format; choose(format: Format): void; text?: string; json: boolean }) {
  return <div className="keys-view-switch" role="group" aria-label="Value format">
    {text !== undefined && <button className="btn" type="button" aria-pressed={format === 'text'} onClick={() => choose('text')}>Text</button>}
    {json && <button className="btn" type="button" aria-pressed={format === 'json'} onClick={() => choose('json')}>JSON</button>}
    <button className="btn" type="button" aria-pressed={format === 'hex'} onClick={() => choose('hex')}>Hex</button>
  </div>;
}
function SingleViewer({ value, text, json, format }: { value: SingleValue; text?: string; json?: JsonNode; format: Format }) {
  const content = useMemo(() => {
    if (format === 'hex') return hexValue(decodeValueBytes(value.bytes).bytes);
    if (format === 'json' && json && text !== undefined) return valueJsonText(text, json);
    return text;
  }, [format, value.bytes, text, json]);
  const shown = content ?? text ?? '';
  const tokens = useMemo(() => format === 'json' ? jsonColours(shown) : undefined, [format, shown]);
  const large = format === 'json' && !tokens;
  return <>
    {large && hasUncolouredLine(shown) && <p className="keys-write-note" role="status">{longLineMessage}</p>}
    {content === undefined && <p role="status">Formatted JSON exceeds the display limit. Showing the original text.</p>}
    {large ? <Suspense fallback={<p role="status">Opening value…</p>}>
      <LargeValueText label="JSON value" value={shown} />
    </Suspense> : <pre className="keys-value-content" aria-label={`${format.toUpperCase()} value`} tabIndex={0}>{tokens ? <JsonTokens tokens={tokens} /> : shown}</pre>}
  </>;
}

const plainRowHeight = 28;
function PlainRows({ columns, rows, selected, onOpen, memory, restorePending }: {
  columns: TableColumn<string>[]; rows: ValueRow[]; selected?: string; onOpen(row: ValueRow): void;
  memory?: { top: number }; restorePending: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const rememberScroll = useScrollMemory(viewport, memory, restorePending);
  const [focus, setFocus] = useState<string>();
  const [box, setBox] = useState({ top: 0, height: 0 });
  useEffect(() => {
    const element = viewport.current!;
    const resize = new ResizeObserver(() => setBox({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, []);
  const { first, start, end } = virtualWindow(box.top, box.height, rows.length, plainRowHeight, 6);
  const shown = rows.slice(start, end);
  const copyFocus = shown.some((row) => row.id === focus) ? focus : rows[first]?.id;
  return <div className="keys-value-plain keys-viewport" role="group" aria-label="Plain value items" ref={viewport}
    onScroll={({ currentTarget }) => {
      setBox({ top: currentTarget.scrollTop, height: currentTarget.clientHeight });
      rememberScroll(currentTarget);
    }}>
    <div style={{ height: rows.length * plainRowHeight, position: 'relative' }}>
      {shown.map((row, index) => <div key={row.id} className="keys-list-row" data-copy-active={row.id === selected || row.id === copyFocus}
        style={{ top: (start + index) * plainRowHeight, height: plainRowHeight }}>
        <button type="button" className="row-button keys-row" aria-pressed={row.id === selected} style={{ height: plainRowHeight }}
          onFocus={() => setFocus(row.id)} onClick={() => onOpen(row)}>{[...row.columns.values()].join(' · ') || 'Empty item'}</button>
        {columns.map(({ id, title }) => {
          const action = row.copy(id, title);
          return action && <CopyButton key={id} action={action} tabIndex={row.id === copyFocus ? 0 : -1} />;
        })}
      </div>)}
    </div>
  </div>;
}
