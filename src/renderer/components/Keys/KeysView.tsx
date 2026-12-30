import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ConnectionProfile, KeyMetadata, KeyPage, KeyScope, KeySearch } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { useConnectionStore } from '../../stores/connections.js';
import { Chevron, Icon } from '../Common/Icon.js';
import { startListing } from './key-listing.js';
import { compareEntries, displayName, keyBytes, keyRows, mergeEntries, type KeyEntry } from './key-names.js';
import { formatKeyTtl } from './key-ttl.js';

const rowHeight = 28;
const overscan = 8;

export function KeysView({ connectionId, visible }: { connectionId: string | null; visible: boolean }) {
  const profile = useConnectionStore((state) => state.profiles.find((item) => item.id === connectionId));
  const live = useConnectionStore((state) => connectionId ? state.states[connectionId] : undefined);
  const [error, setError] = useState('');
  if (!profile) return <p className="keys-message">Connection profile unavailable.</p>;

  const changeConnection = async () => {
    setError('');
    try {
      const store = useConnectionStore.getState();
      if (live?.status === 'connected') await store.disconnect(profile.id);
      else await store.connect(profile.id);
    } catch (error) {
      setError(errorMessage(error));
    }
  };

  return <div className="keys-view">
    <header className="keys-header">
      <h1>Keys <small>· {profile.name}</small></h1>
      <button className="btn" type="button" disabled={live?.status === 'connecting'}
        onClick={() => void changeConnection()}>{live?.status === 'connected' ? 'Disconnect' : 'Connect'}</button>
    </header>
    {live?.status === 'connected'
      ? <KeyBrowser key={live.connectedAt} profile={profile} visible={visible} />
      : live?.status === 'error' || error
        ? <p className="error-banner" role="alert">{live?.status === 'error' ? live.error.message : error}</p>
        : <p className="keys-message" role="status">{live?.status === 'connecting' ? 'Connecting…' : 'Connect to browse keys.'}</p>}
  </div>;
}

type Query = { revision: number; search: KeySearch };

function KeyBrowser({ profile, visible }: { profile: ConnectionProfile; visible: boolean }) {
  const hazelcast = profile.serverType === 'hazelcast';
  const memcached = profile.serverType === 'memcached';
  const [pattern, setPattern] = useState('');
  const [type, setType] = useState('');
  const [database, setDatabase] = useState(String(profile.database));
  const [maps, setMaps] = useState<{ names: string[]; loading: boolean; error: string }>({ names: [], loading: hazelcast, error: '' });
  const [map, setMap] = useState('');
  const [mapRevision, refreshMaps] = useState(0);
  const [query, setQuery] = useState<Query | null>(() => hazelcast ? null : {
    revision: 0,
    search: { scope: memcached ? { kind: 'memcached' } : { kind: 'redis', database: profile.database }, pattern: '', keyType: null },
  });

  useEffect(() => {
    if (!hazelcast) return;
    let current = true;
    void window.cacheg.keys.maps(profile.id).then((names) => {
      if (!current) return;
      setMaps({ names, loading: false, error: '' });
      setMap((map) => names.includes(map) ? map : names[0] ?? '');
      setQuery((previous) => {
        const scope = previous?.search.scope;
        const selected = scope?.kind === 'hazelcast' && names.includes(scope.map) ? scope.map : names[0];
        return selected === undefined ? null : {
          revision: (previous?.revision ?? 0) + 1,
          search: { scope: { kind: 'hazelcast', map: selected }, pattern: '', keyType: null },
        };
      });
    }, (error: unknown) => {
      if (current) setMaps({ names: [], loading: false, error: errorMessage(error) });
    });
    return () => { current = false; };
  }, [hazelcast, mapRevision, profile.id]);

  const search = (scope: KeyScope) => setQuery((previous) => ({
    revision: (previous?.revision ?? 0) + 1,
    search: { scope, pattern: hazelcast ? '' : pattern, keyType: scope.kind === 'redis' ? type || null : null },
  }));

  const controls = <form className="keys-controls" onSubmit={(event) => {
      event.preventDefault();
      if (hazelcast && !map) return;
      search(hazelcast ? { kind: 'hazelcast', map } : memcached ? { kind: 'memcached' } : { kind: 'redis', database: Number(database) });
    }}>
      {hazelcast ? <>
        <label className="form-field">Map
          <select className="form-input" aria-label="Map" value={map} disabled={maps.loading || !maps.names.length}
            onChange={(event) => {
              setMap(event.target.value);
              search({ kind: 'hazelcast', map: event.target.value });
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
          <input className="form-input" value={pattern} maxLength={1024} placeholder={memcached ? 'Any name' : '*'}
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
  return <>
    {!memcached && controls}
    {maps.error && <p className="error-banner" role="alert">{maps.error}</p>}
    {query && <KeyListing key={query.revision} id={profile.id} search={query.search} visible={visible}
      searchControls={memcached ? controls : undefined} />}
  </>;
}

function KeyListing({ id, search, visible, searchControls }: {
  id: string; search: KeySearch; visible: boolean; searchControls?: ReactNode;
}) {
  const active = useRef<ReturnType<typeof startListing> | null>(null);
  const [result, setResult] = useState<{ entries: KeyEntry[]; page?: Omit<KeyPage, 'keys'> }>({ entries: [] });
  const [loading, setLoading] = useState(true);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<KeyEntry | null>(null);
  const [manual, setManual] = useState('');
  const [manualFormat, setManualFormat] = useState('text');
  const [manualError, setManualError] = useState('');
  const groupOnArrival = search.scope.kind === 'redis';
  const snapshotLoaded = search.scope.kind === 'memcached' && result.page?.hasMore === false;
  // Keep snapshot rows append-only until the last page, even between loads.
  const orderedEntries = useMemo(() => snapshotLoaded ? result.entries.slice().sort(compareEntries) : result.entries,
    [result.entries, snapshotLoaded]);
  const grouped = groupOnArrival || snapshotLoaded;
  const rows = useMemo(() => keyRows(orderedEntries, grouped, expanded), [orderedEntries, grouped, expanded]);
  const flushPage = useRef<(() => void) | null>(null);

  useEffect(() => {
    let pending: KeyEntry[] = [];
    let page: Omit<KeyPage, 'keys'> | undefined;
    let timer: number | undefined;
    const publish = () => {
      window.clearTimeout(timer);
      timer = undefined;
      if (!page) return;
      const entries = pending;
      const currentPage = page;
      pending = [];
      page = undefined;
      setResult((previous) => ({
        entries: entries.length ? mergeEntries(previous.entries, entries, groupOnArrival) : previous.entries,
        page: currentPage,
      }));
    };
    const listing = startListing(id, search, ({ keys, ...info }) => {
      for (const key of keys) {
        const binary = atob(key.bytes);
        pending.push(groupOnArrival ? { binary } : { binary, label: key.label, keyType: key.keyType, snapshot: key.snapshot });
      }
      page = info;
      if (timer === undefined) timer = window.setTimeout(publish, 48);
    }, (error) => setError(errorMessage(error)), (loading) => {
      if (!loading) publish();
      setLoading(loading);
    });
    flushPage.current = publish;
    active.current = listing;
    void listing.next();
    return () => {
      listing.stop();
      window.clearTimeout(timer);
      flushPage.current = null;
      active.current = null;
    };
  }, [groupOnArrival, id, search]);

  const page = result.page;
  const canStop = loading || (search.scope.kind === 'memcached' && page?.hasMore && !stopped && !error);
  const count = `${result.entries.length.toLocaleString()} loaded`;
  const status = page?.capped ? `${count} · List limit reached (${page.keyLimit.toLocaleString()} keys or ${page.byteLimit / 1024 / 1024} MiB of key names).`
    : stopped ? `${count} · Listing stopped.`
      : loading ? `${count} · Searching for keys…`
        : error ? count
          : page?.hasMore ? `${count}, more available`
            : result.entries.length ? `${count} · All keys loaded.` : 'No keys found · All keys loaded.';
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
          setSelected({ binary });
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
        {searchControls && <p className="keys-snapshot">Memcached lists a snapshot that may be incomplete on a busy server.</p>}
      </div>
      <button className="btn" type="button"
        disabled={!page?.hasMore || stopped || !!error || loading}
        onClick={() => void active.current?.next()}>Load more</button>
      <button className="btn" type="button" disabled={!canStop} onClick={() => {
        active.current?.stop();
        flushPage.current?.();
        setStopped(true);
        setLoading(false);
      }}>Stop</button>
    </div>
    {error && <p className="error-banner" role="alert">{error}</p>}
    {manualError && <p className="error-banner" role="alert">{manualError}</p>}
    <div className="keys-results">
      <KeyRows id={id} scope={search.scope} rows={rows} visible={visible} selected={selected?.binary}
        expanded={expanded} onOpen={setSelected} onToggle={(group) => setExpanded((previous) => {
          const next = new Set(previous);
          if (next.has(group)) next.delete(group);
          else next.add(group);
          return next;
        })} />
      {selected && <KeyDetails key={selected.binary} id={id} scope={search.scope} entry={selected} />}
    </div>
  </div>;
}

function useVisibleMetadata(id: string, scope: KeyScope, names: string) {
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
  }, [id, names, scope]);
  return result?.names === names ? result : undefined;
}

function KeyRows({ id, scope, rows, visible, selected, expanded, onOpen, onToggle }: {
  id: string;
  scope: KeyScope;
  rows: ReturnType<typeof keyRows>;
  visible: boolean;
  selected?: string;
  expanded: Set<string>;
  onOpen(entry: KeyEntry): void;
  onToggle(id: string): void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, height: 0 });
  const [focused, setFocused] = useState<string | null>(null);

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
  const metadata = useVisibleMetadata(id, scope, names === '[]' ? '' : names);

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
    <div className="keys-viewport" ref={viewport} role="tree" aria-label="Key list"
      onScroll={(event) => setBox({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}>
      <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
        {shown.map((row, index) => {
          const absolute = start + index;
          const group = 'group' in row;
          const key = group ? undefined : row.entry;
          const info = key && metadata?.rows?.get(btoa(key.binary));
          const open = group && expanded.has(row.id);
          const name = displayName(group ? { binary: row.group } : row.entry, row.offset, true);
          const activate = () => 'group' in row ? onToggle(row.id) : onOpen(row.entry);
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
            {group && <small aria-label={`${row.count.toLocaleString()} loaded keys`}>{row.count.toLocaleString()}</small>}
            {(key?.keyType || info) && <small>{key?.keyType ?? (info?.exists ? info.kind : 'Gone')}</small>}
            {info?.exists && <small>{formatKeyTtl(info.ttl)}</small>}
          </button>;
        })}
      </div>
    </div>
  </div>;
}

function KeyDetails({ id, scope, entry }: { id: string; scope: KeyScope; entry: KeyEntry }) {
  const [state, setState] = useState<{ metadata?: KeyMetadata; error?: string }>();
  const bytes = btoa(entry.binary);
  useEffect(() => {
    let current = true;
    void window.cacheg.keys.inspect(id, scope, [bytes], true).then(([metadata]) => {
      if (current) setState({ metadata });
    }, (error: unknown) => {
      if (current) setState({ error: errorMessage(error) });
    });
    return () => { current = false; };
  }, [id, scope, bytes]);
  const snapshot = state?.metadata === undefined ? entry.snapshot : undefined;
  const metadata = state?.metadata ?? snapshot;
  const large = entry.binary.length > 4096;
  return <section className="keys-details" aria-label="Key details">
    <dl>
      <dt>Name</dt><dd><code>{displayName(entry, 0, large)}</code></dd>
      {entry.keyType && <><dt>Key type</dt><dd>{entry.keyType}</dd></>}
      {metadata?.exists && <>
        <dt>Type</dt><dd>{metadata.kind}</dd>
        <dt>TTL</dt><dd>{formatKeyTtl(metadata.ttl)}</dd>
        {metadata.size !== null && <><dt>Size</dt><dd>{metadata.size.toLocaleString()} bytes ({metadata.sizeKind})</dd></>}
      </>}
    </dl>
    {!state && <p role="status">Loading metadata…</p>}
    {state?.error && <p className="error-banner" role="alert">{state.error}</p>}
    {snapshot && <p className="keys-message">Metadata from the snapshot.</p>}
    {metadata && !metadata.exists && <p role="status">This key is no longer present.</p>}
    <details open={large || undefined}>
      <summary>Exact bytes (Base64)</summary>
      <textarea className="form-input" aria-label="Exact bytes (Base64)" readOnly value={bytes} rows={large ? 3 : 1} />
    </details>
  </section>;
}
