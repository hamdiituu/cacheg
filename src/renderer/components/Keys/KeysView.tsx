import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ConnectionProfile, KeyDatabase, KeyMetadata, KeyPage, KeyScope, KeySearch, KeyWrite, KeyView, ValueView, WorkspaceTab } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { useConnectionStore } from '../../stores/connections.js';
import { Chevron, Icon } from '../Common/Icon.js';
import { startListing } from './key-listing.js';
import { compareEntries, displayName, keyBytes, keyRows, mergeEntries, toggleKeyGroup, type KeyEntry, type KeyGroupRow } from './key-names.js';
import { KeysTable } from './KeysTable.js';
import type { FieldColumn } from './key-previews.js';
import { canLeaveValues } from './value-drafts.js';
import { ValueEditor } from './ValueEditor.js';
import { decodeValueBytes } from './value-table.js';
import { KeyValueDetails } from './KeyValueDetails.js';
import { formatKeyTtl } from './key-ttl.js';
import { formatByteSize, formatNumber } from '../../format-number.js';

const rowHeight = 28;
const overscan = 8;

export function KeysView({ tab, visible }: { tab: WorkspaceTab; visible: boolean }) {
  const { connectionId } = tab;
  const view = tab.keyView ?? 'list';
  const profile = useConnectionStore((state) => state.profiles.find((item) => item.id === connectionId));
  const live = useConnectionStore((state) => connectionId ? state.states[connectionId] : undefined);
  const [error, setError] = useState('');
  const [columns, setColumns] = useState<FieldColumn[]>([]);
  const failure = live?.status === 'error' && live.error.category !== 'Cancelled' ? live.error.message : error;
  const connectedAt = live?.status === 'connected' ? live.connectedAt : undefined;

  if (!profile) return <p className="keys-message">Connection profile unavailable.</p>;

  const changeConnection = async () => {
    setError('');
    try {
      const store = useConnectionStore.getState();
      if (live?.status === 'connected' || live?.status === 'connecting') await store.disconnect(profile.id);
      else await store.connect(profile.id);
    } catch (error) {
      if (error && typeof error === 'object' && 'category' in error && error.category === 'Cancelled') return;
      setError(errorMessage(error));
    }
  };

  return <div className="keys-view">
    <header className="keys-header">
      <h1>Keys <small>· {profile.name}</small></h1>
      {profile.readOnly && <span className="keys-write-note">Read-only profile</span>}
      <div className="keys-header-actions">
        <div role="group" aria-label="Keys view" className="keys-view-switch">
          {(['list', 'table'] as const).map((option) => <button key={option} type="button" className="btn"
            aria-pressed={view === option}
            onClick={() => useWorkspaceStore.getState().updateTab(tab.id, { keyView: option })}>
            {option === 'list' ? 'List' : 'Table'}
          </button>)}
        </div>
        <button className="btn" type="button" onClick={() => void changeConnection()}>
          {live?.status === 'connected' ? 'Disconnect' : live?.status === 'connecting' ? 'Cancel Connection' : failure ? 'Retry' : 'Connect'}
        </button>
      </div>
    </header>
    {live?.status !== 'connected' && (failure
      ? <p className="error-banner" role="alert">{failure}</p>
      : <p className="keys-message" role="status">{live?.status === 'connecting' ? 'Connecting…' : 'Connect to browse keys.'}</p>)}
    <KeyBrowser key={JSON.stringify([profile.serverType, profile.host, profile.port, profile.database, profile.clusterName])}
      profile={profile} visible={visible} view={view} tab={tab} connectedAt={connectedAt} columns={columns} onColumns={setColumns} />
  </div>;
}

type Query = { revision: number; search: KeySearch };

type PreviewColumns = { columns: FieldColumn[]; onColumns(columns: FieldColumn[]): void };
function KeyBrowser({ profile, visible, view, tab, connectedAt, columns, onColumns }: {
  profile: ConnectionProfile; visible: boolean; view: KeyView; tab: WorkspaceTab; connectedAt?: number;
} & PreviewColumns) {
  const hazelcast = profile.serverType === 'hazelcast';
  const memcached = profile.serverType === 'memcached';
  const [pattern, setPattern] = useState('');
  const [type, setType] = useState('');
  const redis = !hazelcast && !memcached;
  const [database, setDatabase] = useState(String(profile.database));
  const [keyspace, setKeyspace] = useState<{ connectedAt: number; databases: KeyDatabase[] | null }>();
  const patternHelp = useId();
  const [maps, setMaps] = useState<{ names: string[]; loading: boolean; error: string }>({ names: [], loading: hazelcast, error: '' });
  const [map, setMap] = useState('');
  const [mapRevision, refreshMaps] = useState(0);
  const [query, setQuery] = useState<Query | null>(() => hazelcast || connectedAt === undefined ? null : {
    revision: 0,
    search: { scope: memcached ? { kind: 'memcached' } : { kind: 'redis', database: profile.database }, pattern: '', keyType: null },
  });

  useEffect(() => {
    if (hazelcast || connectedAt === undefined) return;
    setQuery((previous) => previous ?? {
      revision: 0, search: { scope: memcached ? { kind: 'memcached' } : { kind: 'redis', database: profile.database }, pattern: '', keyType: null },
    });
  }, [hazelcast, memcached, connectedAt, profile.database]);

  useEffect(() => {
    if (!hazelcast || connectedAt === undefined) return;
    let current = true;
    void window.cacheg.keys.maps(profile.id).then((names) => {
      if (!current) return;
      setMaps({ names, loading: false, error: '' });
      setMap((map) => names.includes(map) ? map : names[0] ?? '');
      setQuery((previous) => {
        const scope = previous?.search.scope;
        if (scope?.kind === 'hazelcast' && names.includes(scope.map)) return previous;
        const selected = names[0];
        return selected === undefined ? null : {
          revision: (previous?.revision ?? 0) + 1,
          search: { scope: { kind: 'hazelcast', map: selected }, pattern: '', keyType: null },
        };
      });
    }, (error: unknown) => {
      if (current) setMaps({ names: [], loading: false, error: errorMessage(error) });
    });
    return () => { current = false; };
  }, [hazelcast, mapRevision, profile.id, connectedAt]);

  const revision = query?.revision;
  useEffect(() => {
    if (!redis || connectedAt === undefined) return;
    let current = true;
    void window.cacheg.keys.databases(profile.id).then(
      (databases) => { if (current) setKeyspace({ connectedAt, databases }); },
      () => { if (current) setKeyspace({ connectedAt, databases: null }); },
    );
    return () => { current = false; };
  }, [redis, profile.id, connectedAt, revision]);

  const search = (scope: KeyScope, clear = false) => {
    if (clear) {
      setPattern('');
      setType('');
    }
    setQuery((previous) => ({
      revision: (previous?.revision ?? 0) + 1,
      search: { scope, pattern: clear || hazelcast ? '' : pattern, keyType: scope.kind === 'redis' && !clear ? type || null : null },
    }));
  };

  const databases = keyspace && keyspace.connectedAt === connectedAt ? keyspace.databases : null;
  const chooseDatabase = (next: number) => {
    void canLeaveValues([profile.id]).then((allowed) => {
      if (!allowed) return;
      setDatabase(String(next));
      search({ kind: 'redis', database: next }, true);
    });
  };

  const controls = <form className="keys-controls" onSubmit={(event) => {
      event.preventDefault();
      if (connectedAt === undefined) return;
      if (hazelcast && !map) return;
      void canLeaveValues([profile.id]).then((allowed) => {
        if (allowed) search(hazelcast ? { kind: 'hazelcast', map } : memcached ? { kind: 'memcached' } : { kind: 'redis', database: Number(database) });
      });
    }}>
      {hazelcast ? <>
        <label className="form-field">Map
          <select className="form-input" aria-label="Map" value={map} disabled={maps.loading || !maps.names.length}
            onChange={(event) => {
              const next = event.target.value;
              void canLeaveValues([profile.id]).then((allowed) => {
                if (allowed) { setMap(next); search({ kind: 'hazelcast', map: next }); }
              });
            }}>
            {!maps.names.length && <option value="">{maps.loading ? 'Loading maps…' : 'No maps found'}</option>}
            {maps.names.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <button className="btn" type="button" disabled={maps.loading} onClick={() => {
          setMaps((previous) => ({ ...previous, loading: true, error: '' }));
          refreshMaps((revision) => revision + 1);
        }}>Refresh maps</button>
      </> : <>
        {!memcached && <label className="form-field">Database
          <input className="form-input keys-database" type="number" required min={0} max={2_147_483_647}
            value={database} onChange={(event) => setDatabase(event.target.value)} />
        </label>}
        <label className="form-field">{memcached ? 'Name contains' : 'Pattern'}
          <input className="form-input" value={pattern} maxLength={1024} placeholder={memcached ? 'Any name' : 'Name or pattern'}
            aria-describedby={redis ? patternHelp : undefined}
            onChange={(event) => setPattern(event.target.value)} />
        </label>
        {!memcached && <label className="form-field">Type
          <select className="form-input" aria-label="Type" value={type} onChange={(event) => setType(event.target.value)}>
            <option value="">All types</option>
            {['string', 'hash', 'list', 'set', 'zset', 'stream', 'vectorset'].map((kind) => <option key={kind}>{kind}</option>)}
          </select>
        </label>}
        <button className="btn btn-primary" type="submit">Search</button>
      </>}
    </form>;
  return <div className="keys-browser" hidden={connectedAt === undefined && !query}>
    {!memcached && controls}
    {redis && connectedAt !== undefined && <div className="keys-search-guide">
      <p id={patternHelp}>Plain text finds names containing it, including backslashes. <code>* ? [ ]</code> use Redis patterns.
        Use <code>{'*\\**'}</code> to find a literal <code>*</code>.</p>
      {!!databases?.length && <div className="keys-value-actions" role="group" aria-label="Databases with keys">
        <span>Databases with keys</span>
        {databases.map(({ database, keys }) => <button className="btn" type="button" key={database}
          aria-pressed={query?.search.scope.kind === 'redis' && query.search.scope.database === database}
          onClick={() => chooseDatabase(database)}>DB {database} · {formatNumber(keys)} {keys === 1 ? 'key' : 'keys'}</button>)}
      </div>}
    </div>}
    {maps.error && <p className="error-banner" role="alert">{maps.error}</p>}
    {query && <KeyListing key={query.revision} profile={profile} connectedAt={connectedAt} search={query.search} visible={visible} view={view}
      columns={columns} onColumns={onColumns} detailView={tab.valueView ?? 'plain'}
      onDetailView={(valueView) => useWorkspaceStore.getState().updateTab(tab.id, { valueView })}
      searchControls={memcached ? controls : undefined} emptyKeyspace={databases?.length === 0}
      onClearSearch={() => void canLeaveValues([profile.id]).then((allowed) => {
        if (allowed) {
          if (query.search.scope.kind === 'redis') setDatabase(String(query.search.scope.database));
          search(query.search.scope, true);
        }
      })} />}
  </div>;
}

function KeyListing({ profile, connectedAt, search, visible, view, detailView, onDetailView, searchControls, columns, onColumns, emptyKeyspace, onClearSearch }: {
  profile: ConnectionProfile; connectedAt?: number; search: KeySearch; visible: boolean; view: KeyView; searchControls?: ReactNode;
  emptyKeyspace: boolean; onClearSearch(): void;
  detailView: ValueView; onDetailView(view: ValueView): void;
} & PreviewColumns) {
  const { id } = profile;
  const active = useRef<ReturnType<typeof startListing> | null>(null);
  const foreground = useRef(0);
  const groupOnArrival = search.scope.kind === 'redis';
  const groupOnPause = search.scope.kind === 'memcached';
  const [result, setResult] = useState<{
    entries: KeyEntry[]; prefixOrder: KeyEntry[] | null; page?: Omit<KeyPage, 'keys'>; connectedAt?: number;
  }>(() => ({ entries: [], prefixOrder: groupOnArrival ? [] : null }));
  const [loading, setLoading] = useState(true);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [detailSize, setDetailSize] = useState(63);
  const results = useRef<HTMLDivElement>(null);
  const resizeStart = useRef({ y: 0, size: 0, height: 0 });
  const resizeDetails = (size: number) => setDetailSize(Math.max(26, Math.min(84, Math.round(size))));
  const [selected, setSelected] = useState<KeyEntry | null>(null);
  const [manual, setManual] = useState('');
  const [manualFormat, setManualFormat] = useState('text');
  const [manualError, setManualError] = useState('');
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState('');
  const [unknownCreate, setUnknownCreate] = useState(false);
  const [listRefresh, reloadKeys] = useState(0);
  const [refreshed, setRefreshed] = useState<{ entry: KeyEntry }>();
  const listingChanges = useRef(new Set<string>());
  const orderedEntries = result.prefixOrder ?? result.entries;
  const grouped = result.prefixOrder !== null;
  const rows = useMemo(() => view === 'list' ? keyRows(orderedEntries, grouped, expanded) : [],
    [orderedEntries, grouped, expanded, view]);
  const flushPage = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (connectedAt === undefined) return;
    setStopped(false);
    setError('');
    listingChanges.current.clear();
    setResult({ entries: [], prefixOrder: groupOnArrival ? [] : null });
    let pending: KeyEntry[] = [];
    let page: Omit<KeyPage, 'keys'> | undefined;
    let timer: number | undefined;
    const publish = (settled = false) => {
      window.clearTimeout(timer);
      timer = undefined;
      if (!page && !(settled && groupOnPause)) return;
      const entries = pending;
      const currentPage = page;
      pending = [];
      page = undefined;
      setResult((previous) => {
        const added = entries.filter((entry) => !listingChanges.current.has(entry.binary));
        const all = added.length ? previous.entries.concat(added) : previous.entries;
        let prefixOrder = previous.prefixOrder;
        if (prefixOrder && added.length) prefixOrder = mergeEntries(prefixOrder, added, true);
        else if (prefixOrder === null && groupOnPause && settled) prefixOrder = all.slice().sort(compareEntries);
        return { entries: all, prefixOrder, page: currentPage ?? previous.page, connectedAt };
      });
    };
    const listing = startListing(id, search, ({ keys, ...info }) => {
      for (const key of keys) {
        const binary = atob(key.bytes);
        pending.push(groupOnArrival ? { binary } : { binary, label: key.label, keyType: key.keyType, snapshot: key.snapshot });
      }
      page = info;
      if (timer === undefined) timer = window.setTimeout(publish, 48);
    }, (error) => setError(errorMessage(error)), (loading) => {
      if (!loading) publish(true);
      setLoading(loading);
    });
    flushPage.current = () => publish(true);
    active.current = listing;
    void listing.next();
    return () => {
      listing.stop();
      window.clearTimeout(timer);
      flushPage.current = null;
      active.current = null;
    };
  }, [groupOnArrival, groupOnPause, id, search, connectedAt, listRefresh]);

  const page = result.page;
  const canStop = loading || (search.scope.kind === 'memcached' && page?.hasMore && !stopped && !error);
  const count = `${formatNumber(result.entries.length)} loaded`;
  const emptyRedis = search.scope.kind === 'redis' && connectedAt !== undefined && result.connectedAt === connectedAt
    && !!page && !page.hasMore && !page.capped && !loading && !error && !stopped && result.entries.length === 0;
  const noFilterMatches = emptyRedis && ((search.pattern !== '' && search.pattern !== '*') || !!search.keyType);
  const status = page?.capped ? `${count} · List limit reached (${formatNumber(page.keyLimit)} keys or ${formatByteSize(page.byteLimit)} of key names).`
    : stopped ? `${count} · Listing stopped.`
      : loading ? `${count} · Searching for keys…`
        : error ? count
          : page?.hasMore ? `${count}, more available`
            : emptyRedis && search.scope.kind === 'redis'
              ? noFilterMatches ? 'No keys match the pattern or type filter.'
                : `Database ${search.scope.database} is empty.${emptyKeyspace ? ' No databases reported keys.' : ''}`
              : result.entries.length ? `${count} · All keys loaded.` : 'No keys found · All keys loaded.';
  function open(entry: KeyEntry) {
    if (entry.binary === selected?.binary && !creating) return;
    void canLeaveValues([id]).then((allowed) => {
      if (!allowed) return;
      setCreating(false);
      setSelected(entry);
    });
  }

  function acceptMetadata(entry: KeyEntry, metadata: KeyMetadata | null) {
    if (!metadata) listingChanges.current.add(entry.binary);
    setResult((previous) => {
      const replace = (items: KeyEntry[]) => metadata
        ? items.map((item) => item.binary === entry.binary && search.scope.kind === 'memcached'
          ? { ...item, snapshot: metadata } : item)
        : items.filter((item) => item.binary !== entry.binary);
      return { ...previous, entries: replace(previous.entries), prefixOrder: previous.prefixOrder && replace(previous.prefixOrder) };
    });
    setRefreshed({ entry });
  }

  async function create(input: KeyWrite) {
    if (saving || connectedAt === undefined || profile.readOnly) return;
    setSaving(true);
    setCreateError('');
    setUnknownCreate(false);
    try {
      const result = await window.cacheg.keys.write(id, crypto.randomUUID(), input);
      const binary = atob(result.name);
      listingChanges.current.add(binary);
      const entry: KeyEntry = search.scope.kind === 'hazelcast'
        ? { binary, label: decodeValueBytes(input.name ?? '').text, keyType: 'String' }
        : { binary };
      setResult((previous) => {
        if (previous.entries.some((item) => item.binary === binary)) return previous;
        return { ...previous, entries: previous.entries.concat(entry),
          prefixOrder: previous.prefixOrder && mergeEntries(previous.prefixOrder, [entry], true) };
      });
      setCreating(false);
      setSelected(entry);
      setRefreshed({ entry });
    } catch (cause) {
      setCreateError(errorMessage(cause));
      setUnknownCreate(!!cause && typeof cause === 'object' && 'category' in cause && cause.category === 'UnknownWriteOutcome');
    } finally { setSaving(false); }
  }

  return <div className="keys-listing">
    {searchControls && <div className="keys-memcached-controls">
      {searchControls}
      <form className="keys-controls" onSubmit={(event) => {
        event.preventDefault();
        try {
          const binary = atob(manualFormat === 'base64' ? manual : keyBytes(manual));
          if (binary.length < 1 || binary.length > 250) {
            setManualError('A Memcached key must contain between 1 and 250 bytes.');
            return;
          }
          setManualError('');
          open({ binary });
        } catch {
          setManualError('Enter a valid Base64 key name.');
        }
      }}>
        <label className="form-field">Key name
          <input className="form-input" value={manual} required maxLength={manualFormat === 'base64' ? 336 : 250}
            onChange={(event) => { setManual(event.target.value); setManualError(''); }} />
        </label>
        <label className="form-field">Name format
          <select className="form-input" aria-label="Name format" value={manualFormat}
            onChange={(event) => { setManualFormat(event.target.value); setManualError(''); }}>
            <option value="text">Text</option>
            <option value="base64">Base64</option>
          </select>
        </label>
        <button className="btn" type="submit">Open key</button>
      </form>
    </div>}
    <div className="keys-controls keys-list-actions">
      <div>
        <span role="status">{status}</span>
        {noFilterMatches && <button className="btn" type="button" onClick={onClearSearch}>Clear search filters</button>}
        {searchControls && <p className="keys-snapshot">Memcached lists a snapshot that may be incomplete on a busy server.</p>}
      </div>
      <button className="btn" type="button"
        disabled={connectedAt === undefined || !page?.hasMore || stopped || !!error || loading}
        onClick={() => void active.current?.next()}>Load more</button>
      {!profile.readOnly && connectedAt !== undefined && !creating && <button className="btn" type="button" onClick={() => {
        void canLeaveValues([id]).then((allowed) => {
          if (!allowed) return;
          setSelected(null);
          setCreateError('');
          setUnknownCreate(false);
          setCreating(true);
        });
      }}>New key</button>}
      <button className="btn" type="button" disabled={connectedAt === undefined || !canStop} onClick={() => {
        active.current?.stop();
        flushPage.current?.();
        setStopped(true);
        setLoading(false);
      }}>Stop</button>
    </div>
    {error && <p className="error-banner" role="alert">{error}</p>}
    {manualError && <p className="error-banner" role="alert">{manualError}</p>}
    {creating && <div className="keys-create">
      <ValueEditor id={id} scope={search.scope} mode="create" kind={search.scope.kind === 'memcached' ? 'item' : 'string'}
        busy={saving} disabled={connectedAt === undefined || profile.readOnly} onSave={(input) => void create(input)}
        onDiscard={() => setCreating(false)} onCancel={() => void canLeaveValues([id]).then((allowed) => { if (allowed) setCreating(false); })} />
      {createError && <p className="error-banner" role="alert">{createError}</p>}
      {unknownCreate && <button type="button" className="btn" disabled={connectedAt === undefined}
        onClick={() => reloadKeys((previous) => previous + 1)}>Reload keys</button>}
    </div>}
    <div className="keys-results" ref={results}>
      {view === 'list' && <KeyRows id={id} scope={search.scope} rows={rows} visible={visible && connectedAt !== undefined} selected={selected?.binary}
        anchorEntries={groupOnPause && grouped ? orderedEntries : undefined}
        expanded={expanded} onOpen={open} refreshed={refreshed} onToggle={(row) => setExpanded((previous) => toggleKeyGroup(previous, row))} />}
      <KeysTable key={`${connectedAt}:${listRefresh}`} columns={columns} onColumns={onColumns} id={id} scope={search.scope} entries={result.entries}
        binaryNameOrder={groupOnArrival ? result.prefixOrder ?? undefined : undefined} active={view === 'table'} visible={visible && connectedAt !== undefined}
        selected={selected?.binary} onOpen={open} foreground={foreground} refreshed={refreshed}
        hasMore={!!page?.hasMore && !loading && !stopped && !error} onLoadMore={() => void active.current?.next()} />
      {selected && <>
        <div role="separator" tabIndex={0} className="keys-details-resize" aria-label="Resize key details"
          aria-orientation="horizontal" aria-valuemin={26} aria-valuemax={84} aria-valuenow={detailSize}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            const height = results.current?.clientHeight ?? 0;
            if (!height) return;
            resizeStart.current = { y: event.clientY, size: detailSize, height };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const { y, size, height } = resizeStart.current;
            resizeDetails(size + (y - event.clientY) * 100 / height);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            resizeDetails(detailSize + (event.key === 'ArrowUp' ? 5 : -5));
          }} />
        <div className="keys-details-pane" style={{ height: `${detailSize}%` }}>
          <KeyValueDetails key={selected.binary} id={id} scope={search.scope} entry={selected} foreground={foreground}
            view={detailView} onView={onDetailView} onClose={() => setSelected(null)}
            connection={profile.name} readOnly={profile.readOnly} connectedAt={connectedAt}
            onWritten={(entry) => setRefreshed({ entry })} onMetadata={acceptMetadata} />
        </div>
      </>}
    </div>
  </div>;
}

function useVisibleMetadata(id: string, scope: KeyScope, names: string, refreshed?: { entry: KeyEntry }) {
  const [result, setResult] = useState<{ names: string; rows?: Map<string, KeyMetadata>; error?: string }>();
  useEffect(() => {
    if (!names || scope.kind !== 'redis') return;
    let current = true;
    async function read() {
      const keys: string[] = JSON.parse(names);
      const rows = new Map<string, KeyMetadata>();
      try {
        for (let offset = 0; current && offset < keys.length; offset += 64) {
          const batch = keys.slice(offset, offset + 64);
          const values = await window.cacheg.keys.inspect(id, scope, batch, false);
          batch.forEach((name, index) => { if (values[index]) rows.set(name, values[index]); });
        }
        if (current) setResult({ names, rows });
      } catch (error) {
        if (current) setResult({ names, error: errorMessage(error) });
      }
    }
    const delay = window.setTimeout(() => void read(), 90);
    return () => { current = false; window.clearTimeout(delay); };
  }, [id, names, scope, refreshed]);
  return result?.names === names ? result : undefined;
}

function KeyRows({ id, scope, rows, visible, selected, anchorEntries, expanded, onOpen, onToggle, refreshed }: {
  id: string;
  scope: KeyScope;
  rows: ReturnType<typeof keyRows>;
  visible: boolean;
  selected?: string;
  anchorEntries?: KeyEntry[];
  expanded: Set<string>;
  onOpen(entry: KeyEntry): void;
  onToggle(row: KeyGroupRow): void;
  refreshed?: { entry: KeyEntry };
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, height: 0 });
  const [focused, setFocused] = useState<string | null>(null);

  const previousLayout = useRef({ rows, anchorEntries });

  useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = { rows, anchorEntries };
    if (!anchorEntries || !previous.anchorEntries || previous.anchorEntries === anchorEntries) return;
    const element = viewport.current!;
    const top = element.scrollTop;
    const index = Math.floor(top / rowHeight);
    const anchor = previous.rows.at(index);
    if (!anchor) return;
    const next = rows.indexOf(anchor);
    if (next < 0 || next === index) return;
    element.scrollTop = top + (next - index) * rowHeight;
    setBox({ top: element.scrollTop, height: element.clientHeight });
  }, [anchorEntries, rows]);

  useEffect(() => {
    const element = viewport.current!;
    const resize = new ResizeObserver(() => {
      setBox({ top: element.scrollTop, height: element.clientHeight });
    });
    resize.observe(element);
    return () => resize.disconnect();
  }, []);

  const first = Math.min(Math.floor(box.top / rowHeight), Math.max(0, rows.length - 1));
  const last = Math.ceil((box.top + box.height) / rowHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(rows.length, last + overscan);
  const names = scope.kind === 'redis' && visible && box.height > 0
    ? JSON.stringify(rows.slice(first, last).flatMap((row) => 'entry' in row ? [btoa(row.entry.binary)] : [])) : '';
  const metadata = useVisibleMetadata(id, scope, names === '[]' ? '' : names, refreshed);

  function move(index: number) {
    if (index < 0 || index >= rows.length) return;
    const element = viewport.current!;
    const top = index * rowHeight;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = top + rowHeight - element.clientHeight;
    setBox({ top: element.scrollTop, height: element.clientHeight });
    setFocused(rows.at(index)!.id);
    window.requestAnimationFrame(() => element.querySelector<HTMLButtonElement>(`[data-key-index="${index}"]`)?.focus());
  }

  const shown = rows.slice(start, end);
  const tabStop = shown.some((row) => row.id === focused) ? focused : rows.at(first)?.id;
  return <div className="keys-list">
    {metadata?.error && <p className="error-banner" role="alert">{metadata.error}</p>}
    <div className="keys-viewport" style={anchorEntries ? { overflowAnchor: 'none' } : undefined} ref={viewport} role="tree" aria-label="Key list"
      onScroll={(event) => setBox({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}>
      <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
        {shown.map((row, index) => {
          const absolute = start + index;
          const group = 'group' in row;
          const key = group ? undefined : row.entry;
          const info = key && metadata?.rows?.get(btoa(key.binary));
          const open = group && expanded.has(row.id);
          const name = displayName(group ? { binary: row.group } : row.entry, row.offset, true);
          const activate = () => 'group' in row ? onToggle(row) : onOpen(row.entry);
          return <button key={row.id} type="button" role="treeitem" aria-expanded={group ? open : undefined}
            aria-selected={key ? key.binary === selected : undefined} aria-level={row.depth + 1}
            className="row-button keys-row" data-key-index={absolute} tabIndex={row.id === tabStop ? 0 : -1}
            style={{ top: absolute * rowHeight, height: rowHeight, paddingInlineStart: 8 + Math.min(row.depth, 20) * 14 }}
            onFocus={() => setFocused(row.id)} onClick={activate} onKeyDown={(event) => {
              if (event.key === 'ArrowDown') move(absolute + 1);
              else if (event.key === 'ArrowUp') move(absolute - 1);
              else if (event.key === 'Home') move(0);
              else if (event.key === 'End') move(rows.length - 1);
              else if (event.key === 'ArrowRight' && group) {
                if (open) move(absolute + 1);
                else activate();
              } else if (event.key === 'ArrowLeft' && open) activate();
              else if (event.key === 'ArrowLeft' && row.parent >= 0) move(row.parent);
              else return;
              event.preventDefault();
            }}>
            {group ? <Chevron open={open} /> : <Icon name="key" size={12} />}
            <span className="keys-row-name">{name}</span>
            {group && <small aria-label={`${formatNumber(row.count)} loaded keys`}>{formatNumber(row.count)}</small>}
            {(key?.keyType || info) && <small>{key?.keyType ?? (info?.exists ? info.kind : 'Gone')}</small>}
            {info?.exists && <small>{formatKeyTtl(info.ttl)}</small>}
          </button>;
        })}
      </div>
    </div>
  </div>;
}
