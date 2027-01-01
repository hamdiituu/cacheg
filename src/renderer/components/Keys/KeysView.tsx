import { keepValueLoaded, newValueViewMemory } from './value-view-memory.js';
import { CopyButton } from '../Common/CopyButton.js';
import { keyCopy } from './copy-value.js';
import { useSettingsStore } from '../../stores/settings.js';
import { virtualWindow } from '../../virtual-window.js';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { JSON_KEY_TYPE } from '../../../shared/domain/index.js';
import type { ConnectionProfile, KeyDatabase, KeyMetadata, KeyScope, KeySearch, KeyWrite, KeyView, ValueView } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { useWorkspaceStore, type LiveTab } from '../../stores/workspace.js';
import { useConnectionStore } from '../../stores/connections.js';
import { Chevron, Icon } from '../Common/Icon.js';
import { acquireListing, applyListingChange, emptyListing, listingKey, observeKeyMetadata, onKeyChange, publishKeyChange, scopeKey, useKeyListings, type ListingState } from '../../stores/key-listings.js';
import { displayName, keyBytes, keyRows, toggleKeyGroup, type KeyEntry, type KeyGroupRow } from './key-names.js';
import { KeysTable } from './KeysTable.js';
import type { FieldColumn } from './key-previews.js';
import { canLeaveValueTabs, hasValueDraft, subscribeValueDrafts } from './value-drafts.js';
import { ValueEditor } from './ValueEditor.js';
import { decodeValueBytes } from './value-table.js';
import { KeyValueDetails } from './KeyValueDetails.js';
import { KeyTypeBadge, KeyTtlText } from './KeyColours.js';
import { NewKeyButton } from './NewKeyButton.js';
import { formatByteSize, formatNumber } from '../../format-number.js';

const rowHeight = 28;
const overscan = 8;
const emptyRows = keyRows([], false, new Set());

/** Only some Redis and Valkey servers have the JSON document type. */
const useHasJson = (id: string) => useConnectionStore((state) => {
  const live = state.states[id];
  return live?.status === 'connected' && live.server.json === true;
});

function chooseView(id: string, choice: { keyView: KeyView } | { valueView: ValueView }) {
  useWorkspaceStore.getState().updateTab(id, choice);
  void useSettingsStore.getState().setViews('keyView' in choice ? { keys: choice.keyView } : { values: choice.valueView });
}

export const KeysView = memo(function KeysView({ tab, visible }: { tab: LiveTab; visible: boolean }) {
  return tab.keyTarget ? <ValueTab tab={tab} target={tab.keyTarget} visible={visible} /> : <KeysBrowserTab tab={tab} visible={visible} />;
});

function ValueTab({ tab, target, visible }: { tab: LiveTab; target: NonNullable<LiveTab['keyTarget']>; visible: boolean }) {
  const profile = useConnectionStore((state) => state.profiles.find((item) => item.id === tab.connectionId));
  const live = useConnectionStore((state) => tab.connectionId ? state.states[tab.connectionId] : undefined);
  const foreground = useRef(0);
  const [memory] = useState(newValueViewMemory);
  const retained = useSyncExternalStore(subscribeValueDrafts, () => hasValueDraft(tab.id));
  if (!keepValueLoaded(visible, retained)) return null;
  if (!profile) return <p className="keys-message">Connection profile unavailable.</p>;
  return <div className="keys-view keys-value-tab">
    {live?.status !== 'connected' && <p className="keys-message">Connect to browse keys.</p>}
    <KeyValueDetails memory={memory}
    id={profile.id} tabId={tab.id} connectedAt={live?.status === 'connected' ? live.connectedAt : undefined} scope={target.scope} entry={target.entry}
    connection={profile.name} readOnly={profile.readOnly} foreground={foreground} view={tab.valueView ?? 'table'}
    onView={(valueView) => chooseView(tab.id, { valueView })}
    onClose={() => useWorkspaceStore.getState().closeTab(tab.id)}
    deleteRequested={target.action === 'delete'}
    onDeleteHandled={() => useWorkspaceStore.getState().updateTab(tab.id, { keyTarget: { ...target, action: undefined } })} /></div>;
}

function KeysBrowserTab({ tab, visible }: { tab: LiveTab; visible: boolean }) {
  const { connectionId } = tab;
  const view = tab.keyView ?? 'table';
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
            onClick={() => chooseView(tab.id, { keyView: option })}>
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
  profile: ConnectionProfile; visible: boolean; view: KeyView; tab: LiveTab; connectedAt?: number;
} & PreviewColumns) {
  const hazelcast = profile.serverType === 'hazelcast';
  const memcached = profile.serverType === 'memcached';
  const initialScope = tab.keyScope;
  const [pattern, setPattern] = useState('');
  const [type, setType] = useState('');
  const json = useHasJson(profile.id);
  const redis = !hazelcast && !memcached;
  const [database, setDatabase] = useState(String(initialScope?.kind === 'redis' ? initialScope.database : profile.database));
  const [keyspace, setKeyspace] = useState<{ connectedAt: number; databases: KeyDatabase[] | null }>();
  const patternHelp = useId();
  const [maps, setMaps] = useState<{ names: string[]; loading: boolean; error: string }>({ names: [], loading: hazelcast, error: '' });
  const [map, setMap] = useState(initialScope?.kind === 'hazelcast' ? initialScope.map : '');
  const [mapRevision, refreshMaps] = useState(0);
  const [createMap, setCreateMap] = useState('');
  const [namingMap, setNamingMap] = useState(false);
  const [query, setQuery] = useState<Query | null>(() => (hazelcast && initialScope?.kind !== 'hazelcast') || connectedAt === undefined ? null : {
    revision: 0,
    search: { scope: initialScope ?? (memcached ? { kind: 'memcached' } : { kind: 'redis', database: profile.database }), pattern: '', keyType: null },
  });

  useEffect(() => {
    if (hazelcast || connectedAt === undefined) return;
    setQuery((previous) => previous ?? {
      revision: 0, search: { scope: initialScope ?? (memcached ? { kind: 'memcached' } : { kind: 'redis', database: profile.database }), pattern: '', keyType: null },
    });
  }, [hazelcast, memcached, connectedAt, profile.database, initialScope]);

  useEffect(() => {
    if (!hazelcast || connectedAt === undefined) return;
    let current = true;
    void window.cacheg.keys.maps(profile.id).then((names) => {
      if (!current) return;
      const available = initialScope?.kind === 'hazelcast' && !names.includes(initialScope.map) ? [initialScope.map, ...names] : names;
      setMaps({ names: available, loading: false, error: '' });
      setMap((map) => available.includes(map) ? map : available[0] ?? '');
      setQuery((previous) => {
        const scope = previous?.search.scope;
        if (scope?.kind === 'hazelcast' && available.includes(scope.map)) return previous;
        const selected = available[0];
        return selected === undefined ? null : {
          revision: (previous?.revision ?? 0) + 1,
          search: { scope: { kind: 'hazelcast', map: selected }, pattern: '', keyType: null },
        };
      });
    }, (error: unknown) => {
      if (current) setMaps({ names: [], loading: false, error: errorMessage(error) });
    });
    return () => { current = false; };
  }, [hazelcast, mapRevision, profile.id, connectedAt, initialScope]);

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

  useEffect(() => {
    const scope = query?.search.scope;
    if (scope?.kind === 'hazelcast' && !tab.keyScope) {
      useWorkspaceStore.getState().updateTab(tab.id, { keyScope: scope });
    }
  }, [query, tab.id, tab.keyScope]);

  const search = (scope: KeyScope, clear = false) => {
    const persisted = scope.kind === 'memcached' || (scope.kind === 'redis' && scope.database === profile.database) ? undefined : scope;
    if ((tab.keyScope && scopeKey(tab.keyScope)) !== (persisted && scopeKey(persisted))) {
      useWorkspaceStore.getState().updateTab(tab.id, { keyScope: persisted });
    }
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
    void canLeaveValueTabs([tab.id]).then((allowed) => {
      if (!allowed) return;
      setDatabase(String(next));
      search({ kind: 'redis', database: next }, true);
    });
  };

  const controls = <form className="keys-controls" onSubmit={(event) => {
      event.preventDefault();
      if (connectedAt === undefined) return;
      if (hazelcast && !map) return;
      void canLeaveValueTabs([tab.id]).then((allowed) => {
        if (allowed) search(hazelcast ? { kind: 'hazelcast', map } : memcached ? { kind: 'memcached' } : { kind: 'redis', database: Number(database) });
      });
    }}>
      {hazelcast ? <>
        <label className="form-field">Map
          <select className="form-input" aria-label="Map" value={map} disabled={maps.loading || !maps.names.length}
            onChange={(event) => {
              const next = event.target.value;
              void canLeaveValueTabs([tab.id]).then((allowed) => {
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
        {query && !profile.readOnly && connectedAt !== undefined && !namingMap &&
          <button className="btn" type="button" onClick={() => setNamingMap(true)}>New map</button>}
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
            {(json || type === JSON_KEY_TYPE) && <option value={JSON_KEY_TYPE}>JSON</option>}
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
    {hazelcast && (!query || namingMap) && !profile.readOnly && connectedAt !== undefined && !maps.loading && !maps.error &&
      (tab.keyAction === 'create' || namingMap ? <form className="keys-controls" aria-label="New key destination" onSubmit={(event) => {
        event.preventDefault();
        if (!createMap.trim()) return;
        void canLeaveValueTabs([tab.id]).then((allowed) => {
          if (!allowed) return;
          setNamingMap(false);
          setMap(createMap);
          search({ kind: 'hazelcast', map: createMap }, true);
          useWorkspaceStore.getState().updateTab(tab.id, { keyAction: 'create' });
        });
      }}>
        <label className="form-field">Map name<input className="form-input" required maxLength={256} autoFocus
          value={createMap} onChange={(event) => setCreateMap(event.target.value)} /></label>
        <button className="btn" type="button" onClick={() => {
          setNamingMap(false);
          useWorkspaceStore.getState().updateTab(tab.id, { keyAction: undefined });
        }}>Cancel</button>
        <button className="btn btn-primary" type="submit">Continue</button>
        <p className="keys-write-note">Hazelcast creates a new map with its first entry.</p>
      </form> : <div className="keys-controls"><NewKeyButton onOpen={() => useWorkspaceStore.getState().updateTab(tab.id, { keyAction: 'create' })} /></div>)}
    {maps.error && <p className="error-banner" role="alert">{maps.error}</p>}
    {query && <KeyListing key={query.revision} retryError={query.revision > 0} tab={tab} profile={profile} connectedAt={connectedAt} search={query.search} visible={visible} view={view}
      columns={columns} onColumns={onColumns} detailView={tab.valueView ?? 'table'}
      onDetailView={(valueView) => chooseView(tab.id, { valueView })}
      searchControls={memcached ? controls : undefined} emptyKeyspace={databases?.length === 0}
      onClearSearch={() => void canLeaveValueTabs([tab.id]).then((allowed) => {
        if (allowed) {
          if (query.search.scope.kind === 'redis') setDatabase(String(query.search.scope.database));
          search(query.search.scope, true);
        }
      })} />}
  </div>;
}

function KeyListing({ retryError, tab, profile, connectedAt, search, visible, view, detailView, onDetailView, searchControls, columns, onColumns, emptyKeyspace, onClearSearch }: {
  retryError: boolean; tab: LiveTab; profile: ConnectionProfile; connectedAt?: number; search: KeySearch; visible: boolean; view: KeyView; searchControls?: ReactNode;
  emptyKeyspace: boolean; onClearSearch(): void;
  detailView: ValueView; onDetailView(view: ValueView): void;
} & PreviewColumns) {
  const { id } = profile;
  const json = useHasJson(id);
  const active = useRef<ReturnType<typeof acquireListing> | null>(null);
  const foreground = useRef(0);
  const groupOnArrival = search.scope.kind === 'redis';
  const groupOnPause = search.scope.kind === 'memcached';
  const key = listingKey(id, search);
  const snapshot = useKeyListings((state) => state[key] ?? emptyListing);
  const [paused, setPaused] = useState<ListingState>();
  const stopped = !!paused;
  const result = connectedAt === undefined ? emptyListing : paused ?? snapshot;
  const { page, error } = result;
  const loading = result.loading && !stopped;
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
  const orderedEntries = result.prefixOrder ?? result.entries;
  const grouped = result.prefixOrder !== null;
  const tabId = tab.id;
  useLayoutEffect(() => {
    const { updateTab } = useWorkspaceStore.getState();
    if (!selected) return;
    updateTab(tabId, { inlineKey: { scope: search.scope, entry: selected } });
    return () => updateTab(tabId, { inlineKey: undefined });
  }, [tabId, search.scope, selected]);
  const rows = useMemo(() => view === 'list' ? keyRows(orderedEntries, grouped, expanded) : emptyRows,
    [orderedEntries, grouped, expanded, view]);

  useEffect(() => {
    if (connectedAt === undefined) return;
    setPaused(undefined);
    const restart = !!listRefresh || (retryError && !!useKeyListings.getState()[key]?.error);
    const listing = acquireListing(id, search, false, !restart);
    if (restart) listing.refresh();
    active.current = listing;
    return () => {
      listing.release();
      active.current = null;
    };
  }, [id, search, connectedAt, key, listRefresh, retryError]);

  useEffect(() => onKeyChange((change) => {
    if (change.id !== id || scopeKey(change.scope) !== scopeKey(search.scope)) return;
    setRefreshed({ entry: change.entry });
    setPaused((previous) => previous && applyListingChange(previous, search, change.entry, change.metadata, !!change.created));
  }), [id, search]);

  const beginCreate = useCallback(() => {
    void canLeaveValueTabs([tab.id]).then((allowed) => {
      if (!allowed) return;
      setSelected(null);
      setCreateError('');
      setUnknownCreate(false);
      setCreating(true);
    });
  }, [tab.id]);

  useEffect(() => {
    if (tab.keyAction !== 'create' || connectedAt === undefined) return;
    useWorkspaceStore.getState().updateTab(tab.id, { keyAction: undefined });
    if (!profile.readOnly) beginCreate();
  }, [tab.id, tab.keyAction, connectedAt, profile.readOnly, beginCreate]);

  const canStop = loading || (search.scope.kind === 'memcached' && page?.hasMore && !stopped && !error);
  const count = `${formatNumber(result.entries.length)} loaded`;
  const emptyRedis = search.scope.kind === 'redis' && connectedAt !== undefined
    && !!page && !page.hasMore && !page.capped && !loading && !error && !stopped && result.entries.length === 0;
  const emptyScope = connectedAt !== undefined && !!page && !page.hasMore && !page.capped
    && !loading && !error && !stopped && result.entries.length === 0;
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
    void canLeaveValueTabs([tab.id]).then((allowed) => {
      if (!allowed) return;
      setCreating(false);
      setSelected(entry);
    });
  }

  async function create(input: KeyWrite) {
    if (saving || connectedAt === undefined || profile.readOnly) return;
    setSaving(true);
    setCreateError('');
    setUnknownCreate(false);
    try {
      const result = await window.cacheg.keys.write(id, crypto.randomUUID(), input);
      const binary = atob(result.name);
      const entry: KeyEntry = search.scope.kind === 'hazelcast'
        ? { binary, label: decodeValueBytes(input.name ?? '').text, keyType: 'String' }
        : { binary };
      publishKeyChange({ id, scope: search.scope, entry, source: tab.id }, undefined, true);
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
      {!profile.readOnly && connectedAt !== undefined && !creating && !emptyScope && <NewKeyButton onOpen={beginCreate} />}
      <button className="btn" type="button" disabled={connectedAt === undefined || !canStop} onClick={() => {
        const frozen = active.current?.stop();
        if (frozen) setPaused(frozen);
      }}>Stop</button>
      {search.scope.kind !== 'hazelcast' && <button className="btn" type="button" disabled={connectedAt === undefined}
        onClick={() => useWorkspaceStore.getState().openConsole(id, search.scope)}>Open Console</button>}
    </div>
    {emptyScope && !profile.readOnly && !creating && <div className="keys-empty-action"><NewKeyButton onOpen={beginCreate} /></div>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {manualError && <p className="error-banner" role="alert">{manualError}</p>}
    {creating && <div className="keys-create">
      <ValueEditor id={id} tabId={tab.id} scope={search.scope} json={json} mode="create" kind={search.scope.kind === 'memcached' ? 'item' : 'string'}
        busy={saving} disabled={connectedAt === undefined || profile.readOnly} onSave={(input) => void create(input)}
        onDiscard={() => setCreating(false)} onCancel={() => void canLeaveValueTabs([tab.id]).then((allowed) => { if (allowed) setCreating(false); })} />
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
          <KeyValueDetails key={selected.binary} id={id} tabId={tab.id} scope={search.scope} entry={selected} foreground={foreground}
            view={detailView} onView={onDetailView} onClose={() => setSelected(null)}
            connection={profile.name} readOnly={profile.readOnly} connectedAt={connectedAt}
            onWritten={(entry) => setRefreshed({ entry })} />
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
          if (current) values.forEach((value, i) => observeKeyMetadata(id, scope, { binary: atob(batch[i]!) }, value));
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
    const { top, first: index } = virtualWindow(element.scrollTop, element.clientHeight, previous.rows.length, rowHeight, 0);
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

  const { first, last, start, end } = virtualWindow(box.top, box.height, rows.length, rowHeight, overscan);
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
          const info = key && (metadata?.rows?.get(btoa(key.binary)) ?? key.snapshot);
          const type = key?.keyType ?? (info?.exists ? info.kind : undefined);
          const open = group && expanded.has(row.id);
          const name = displayName(group ? { binary: row.group } : row.entry, row.offset, true);
          const activate = () => 'group' in row ? onToggle(row) : onOpen(row.entry);
          return <div key={row.id} className="keys-list-row" data-copy-active={key?.binary === selected || row.id === tabStop}
            style={{ top: absolute * rowHeight, height: rowHeight }}>
            <button type="button" role="treeitem" aria-expanded={group ? open : undefined}
            aria-label={key ? name : undefined} aria-description={key ? type : undefined}
            aria-selected={key ? key.binary === selected : undefined} aria-level={row.depth + 1}
            className="row-button keys-row" data-key-index={absolute} tabIndex={row.id === tabStop ? 0 : -1}
            style={{ height: rowHeight, paddingInlineStart: 8 + Math.min(row.depth, 20) * 14 }}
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
            {group ? <Chevron open={open} /> : <span data-tree-icon="key"><Icon name="key" size={12} /></span>}
            <span className="keys-row-name">{name}</span>
            {group && <small aria-label={`${formatNumber(row.count)} loaded keys`}>{formatNumber(row.count)}</small>}
            {type ? <KeyTypeBadge type={type} /> : info && <small>Gone</small>}
            {info?.exists && <KeyTtlText ttl={info.ttl} />}
            </button>
            {key && <CopyButton action={keyCopy(key, scope)} tabIndex={row.id === tabStop ? 0 : -1} />}
          </div>;
        })}
      </div>
    </div>
  </div>;
}
