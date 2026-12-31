import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ConnectionGroup, ConnectionProfile, KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { confirmAction } from '../../confirm-action.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { useUpdatesStore } from '../../stores/updates.js';
import { useSavedLibraryStore } from '../../stores/saved.js';
import { CacheGBrand } from '../Brand/CacheGBrand.js';
import { ActionDialog } from '../Common/ActionDialog.js';
import { ContextMenu, type ContextMenuItem } from '../Common/ContextMenu.js';
import { Chevron, Icon } from '../Common/Icon.js';
import { SERVER_LABELS } from '../../../shared/domain/index.js';
import { profileEndpoint, profileFields } from '../Connections/connection-draft.js';
import { ProfileDot } from '../Connections/ProfileDot.js';
import { useSavedTree } from './SavedTree.js';
import { emptyListing, listingKey, profileDatabases, scopeKey, unfiltered } from '../../stores/key-listings.js';
import { useToastStore } from '../../stores/toasts.js';
import { byteName, displayName, toggleKeyGroup, type KeyEntry } from '../Keys/key-names.js';
import { formatNumber } from '../../format-number.js';
import { flattenTree, type TreeChild, type TreeNode } from './tree-model.js';
import { VirtualTree } from './VirtualTree.js';
import { sidebarKeyRows, sidebarOrder, useLoadedKeySearch, useSidebarCatalogs, useSidebarListings } from './use-sidebar-data.js';

const SIDEBAR_MIN_WIDTH = 180;
const SIDEBAR_MAX_WIDTH = 520;
const PROFILE_DRAG = 'application/x-cacheg-profile';

type NameAction =
  | { kind: 'new-group' }
  | { kind: 'rename-group'; group: ConnectionGroup }
  | { kind: 'rename-profile' | 'duplicate-profile'; profile: ConnectionProfile };

export function Explorer({ onProfile, updatesConfigured }: {
  onProfile(id: string | null, creating?: boolean): void;
  updatesConfigured: boolean;
}) {
  const { groups, profiles, updateGroup, createGroup, deleteGroup, saveProfile, deleteProfile, loading, error: loadError } = useConnectionStore();
  const open = useWorkspaceStore((state) => state.openView);
  const activeTab = useWorkspaceStore((state) => state.tabs.find((tab) => tab.id === state.activeTabId));
  const selectedKey = activeTab?.keyTarget ?? activeTab?.inlineKey;
  const { states: connectionStates, selectedProfileId, selectProfile, draftDirty, draftBusy } = useConnectionStore();
  const sidebarWidth = useWorkspaceStore((state) => state.sidebarWidth);
  const setSidebarWidth = useWorkspaceStore((state) => state.setSidebarWidth);
  const phase = useUpdatesStore((state) => state.phase);
  const { folders, items } = useSavedLibraryStore();
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState<Map<string, number | undefined>>(() => new Map());
  const [scopesOpen, setScopesOpen] = useState<Set<string>>(() => new Set());
  const [refreshes, setRefreshes] = useState<Map<string, number>>(() => new Map());
  const [prefixes, setPrefixes] = useState<Map<string, Set<string>>>(() => new Map());
  const [openedGroups, setOpenedGroups] = useState<Set<string>>(() => new Set());
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [nameAction, setNameAction] = useState<NameAction | null>(null);
  const [moveTarget, setMoveTarget] = useState<ConnectionProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const anchor = useRef<{ x: number; width: number } | null>(null);
  const term = search.trim().toLocaleLowerCase();
  const saved = useSavedTree(term);
  const connected = profiles.flatMap((profile) => {
    const state = connectionStates[profile.id];
    return state?.status === 'connected' ? [{ profile, epoch: state.connectedAt }] : [];
  });
  useEffect(() => {
    const seen = new Set<string>();
    return useConnectionStore.subscribe(({ states, profiles }, previous) => {
      for (const { id, groupId } of profiles) {
        const state = states[id];
        if (previous.states[id]?.status === 'connected' && state?.status !== 'connected') {
          const start = `[${JSON.stringify(id)},`;
          setScopesOpen((scopes) => new Set([...scopes].filter((key) => !key.startsWith(start))));
          setPrefixes((groups) => new Map([...groups].filter(([key]) => !key.startsWith(start))));
        }
        if (!state || state.status === 'disconnected') { seen.delete(id); continue; }
        if (seen.has(id)) continue;
        seen.add(id);
        if (groupId) setOpenedGroups((previous) => new Set(previous).add(groupId));
      }
    });
  }, []);
  const epochs = new Map(connected.map(({ profile, epoch }) => [profile.id, epoch]));
  const profileOpen = (id: string) => !collapsed.has(id) || collapsed.get(id) !== epochs.get(id);
  const groupOpen = (id: string | null) => !id || openedGroups.has(id) || !groups.find((group) => group.id === id)?.collapsed;
  const demanded = connected.filter(({ profile }) => profileOpen(profile.id) && groupOpen(profile.groupId));
  const { catalogs, refresh: refreshCatalog } = useSidebarCatalogs(demanded);
  const catalogById = new Map(connected.map(({ profile, epoch }) => {
    const catalog = catalogs[profile.id]?.epoch === epoch ? catalogs[profile.id] : undefined;
    const scopes: { scope: KeyScope; label: string; count?: number | null }[] =
      profile.serverType === 'memcached' ? [{ scope: { kind: 'memcached' }, label: profile.name }]
        : profile.serverType === 'hazelcast' ? (catalog?.maps ?? []).map((map) => ({ scope: { kind: 'hazelcast', map }, label: map }))
          : profileDatabases(profile.database, catalog?.databases ?? null).map(({ database, keys }) =>
            ({ scope: { kind: 'redis', database }, label: `DB ${database}`, count: keys }));
    return [profile.id, { catalog, scopes }];
  }));
  const canonical = new Set<string>();
  const targets = connected.flatMap(({ profile, epoch }) =>
    (catalogById.get(profile.id)?.scopes ?? []).flatMap(({ scope }) => {
      const key = listingKey(profile.id, unfiltered(scope));
      canonical.add(key);
      if (!profileOpen(profile.id) || !groupOpen(profile.groupId)) return [];
      return scope.kind === 'memcached' || scopesOpen.has(key)
        ? [{ id: profile.id, scope, epoch, refresh: refreshes.get(key) ?? 0 }] : [];
    }));
  const listingActions = useSidebarListings(targets);
  const { listings, matches: keyMatches } = useLoadedKeySearch(term, canonical);
  function matches(profile: ConnectionProfile) {
    return [profile.name, profile.host, profile.username].some((field) => field.toLocaleLowerCase().includes(term))
      || folders.some((folder) => folder.connectionId === profile.id && folder.name.toLocaleLowerCase().includes(term))
      || items.some((item) => item.connectionId === profile.id && [item.name, ...item.tags].join(' ').toLocaleLowerCase().includes(term))
      || catalogById.get(profile.id)?.scopes.some(({ scope, label }) => label.toLocaleLowerCase().includes(term)
        || !!keyMatches?.[listingKey(profile.id, unfiltered(scope))]?.length);
  }
  const ungrouped = profiles.filter((profile) => !profile.groupId && matches(profile));

  function toggleConnection(profile: ConnectionProfile) {
    selectProfile(profile.id);
    setSelectedGroup(null);
    run(async () => {
      const store = useConnectionStore.getState();
      const status = store.states[profile.id]?.status;
      if (status === 'connected' || status === 'connecting') {
        await store.disconnect(profile.id);
        return;
      }
      try {
        await store.connect(profile.id);
      } catch (caught) {
        if (caught && typeof caught === 'object' && 'category' in caught && caught.category === 'Cancelled') return;
        if (useConnectionStore.getState().states[profile.id]?.status !== 'error') throw caught;
      }
    });
  }

  function run(operation: () => Promise<unknown>) {
    setError('');
    void operation().catch((caught) => setError(errorMessage(caught)));
  }

  function showMenu(event: React.MouseEvent, items: ContextMenuItem[]) {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ x: event.clientX || rect.left, y: event.clientY || rect.bottom, items });
  }

  function saveGroupMembership(profile: ConnectionProfile, groupId: string | null) {
    return saveProfile({ ...profileFields(profile), groupId, secret: { action: 'keep' } }, profile.id);
  }

  function groupDropProps(id: string) {
    return {
      onDragOver: (event: React.DragEvent) => {
        if (!event.dataTransfer.types.includes(PROFILE_DRAG)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setDropTarget(id);
      },
      onDragLeave: (event: React.DragEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
      },
      onDrop: (event: React.DragEvent) => {
        const profile = profiles.find((item) => item.id === event.dataTransfer.getData(PROFILE_DRAG));
        if (!profile) return;
        event.preventDefault();
        event.stopPropagation();
        setDropTarget(null);
        if (profile.groupId !== id) run(() => saveGroupMembership(profile, id));
      },
    };
  }

  return (
    <nav className="shell-sidebar" aria-label="Explorer" data-testid="explorer-sidebar"
      style={{ width: `clamp(${SIDEBAR_MIN_WIDTH}px, ${sidebarWidth}px, min(${SIDEBAR_MAX_WIDTH}px, 55vw))` }}>
      <header className="sidebar-header">
        <button type="button" className="btn btn-quiet explorer-brand" aria-label="Welcome" onClick={() => open('welcome')}><CacheGBrand /></button>
        <div className="explorer-header-actions">
          <button type="button" className="sidebar-header-action" aria-label="Manage connections" title="Manage connections"
            onClick={() => open('connections')}><Icon name="connection" /></button>
          <button type="button" className="sidebar-header-action" aria-label="Add a connection" title="Add a connection"
            onClick={() => onProfile(null, true)}><Icon name="plus" /></button>
          <button type="button" className="sidebar-header-action" aria-label="Create group" title="Create group"
            onClick={() => { setError(''); setNameAction({ kind: 'new-group' }); }}><Icon name="folder" /></button>
        </div>
      </header>
      <div className="explorer-search">
        <input className="form-input" aria-label="Search Explorer" placeholder="Search names" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      {(loadError || error) && !nameAction && !moveTarget && <div className="error-banner" role="alert">{loadError ?? error}</div>}
      <p className="explorer-search-note">Search covers loaded keys only.</p>
      {loading && !profiles.length && !groups.length && <p className="explorer-empty" role="status">Loading connections…</p>}
      {!loading && !profiles.length && !groups.length && (
        <div className="explorer-empty">
          <p>Add a connection to organize its profile and saved notes here.</p>
          <button type="button" className="btn" onClick={() => onProfile(null, true)}><Icon name="plus" /> Add a connection</button>
        </div>
      )}
      <VirtualTree tree={flattenTree([
        ...groups.flatMap(renderGroup), ...ungrouped.map(renderProfile), saved.rowsFor(null, 'workspace'),
      ])} />
      {saved.dialogs}
      <footer className="sidebar-footer">
        <button type="button" className="btn btn-quiet" onClick={() => open('settings')}><Icon name="settings" /> Settings</button>
        <button type="button" className="btn btn-quiet" onClick={() => open('activity')}><Icon name="history" /> Activity Log</button>
        {updatesConfigured && <button type="button" className="btn btn-quiet" onClick={() => open('updates')}>
          <Icon name="update" /> {phase === 'available' ? 'Update available' : 'Updates'}
        </button>}
      </footer>
      <div className="sidebar-resize-handle" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"
        aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={SIDEBAR_MAX_WIDTH} aria-valuenow={sidebarWidth} tabIndex={0}
        title="Drag to resize sidebar · double-click to reset"
        onDoubleClick={() => setSidebarWidth(260)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          anchor.current = { x: event.clientX, width: event.currentTarget.parentElement?.clientWidth ?? sidebarWidth };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (anchor.current) setSidebarWidth(Math.min(window.innerWidth * 0.55, anchor.current.width + event.clientX - anchor.current.x));
        }}
        onLostPointerCapture={() => { anchor.current = null; }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 25 : 10;
          const widths: Record<string, number> = { ArrowLeft: sidebarWidth - step, ArrowRight: sidebarWidth + step,
            Home: SIDEBAR_MIN_WIDTH, End: Math.min(SIDEBAR_MAX_WIDTH, Math.floor(window.innerWidth * 0.55)) };
          const value = widths[event.key];
          if (value === undefined) return;
          event.preventDefault();
          setSidebarWidth(value);
        }} />
      {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
      {nameAction && renderNameDialog(nameAction)}
      {moveTarget && <MoveProfileDialog profile={moveTarget} groups={groups} onClose={() => setMoveTarget(null)}
        onMove={async (groupId) => { await saveGroupMembership(moveTarget, groupId); setMoveTarget(null); }} />}
    </nav>
  );

  function renderGroup(group: ConnectionGroup): TreeNode[] {
    const members = profiles.filter((profile) => profile.groupId === group.id);
    const groupMatches = group.name.toLocaleLowerCase().includes(term);
    const visible = groupMatches ? members : members.filter(matches);
    if (!groupMatches && !visible.length) return [];
    const expanded = !!term || groupOpen(group.id);
    const toggle = () => {
      if (term) return;
      setOpenedGroups((previous) => { const next = new Set(previous); next.delete(group.id); return next; });
      run(() => updateGroup({ ...group, collapsed: expanded }));
    };
    return [{
      id: `group:${group.id}`, label: group.name, expanded, selected: selectedGroup === group.id,
      activate: () => { setSelectedGroup(group.id); toggle(); }, toggle,
      children: expanded ? visible.map(renderProfile) : undefined,
      props: {
        ...groupDropProps(group.id),
        style: dropTarget === group.id ? { outline: '1px solid var(--color-focus)', outlineOffset: -1 } : undefined,
        onContextMenu: (event) => showMenu(event, [
          { label: 'Rename Group…', onSelect: () => { setError(''); setNameAction({ kind: 'rename-group', group }); } },
          { label: 'Delete Group…', danger: true, onSelect: () => run(async () => {
            if (await confirmAction(`Delete group “${group.name}”? Its profiles will move to the ungrouped list.`)) await deleteGroup(group.id);
          }) },
        ]),
      },
      content: () => <><span className="tree-chevron"><Chevron open={expanded} /></span><Icon name="folder" />
        <span className="tree-name">{group.name}</span></>,
    }];
  }

  function openKeys(profile: ConnectionProfile, scope?: KeyScope, action?: 'create') {
    const defaultScope: KeyScope | undefined = profile.serverType === 'memcached' ? { kind: 'memcached' }
      : profile.serverType === 'hazelcast' ? undefined : { kind: 'redis', database: profile.database };
    useWorkspaceStore.getState().openKeys(profile.id, scope, action, defaultScope);
  }

  function scopeMenu(profile: ConnectionProfile, scope: KeyScope, refresh: () => void): ContextMenuItem[] {
    return [
      { label: 'Open Keys', onSelect: () => openKeys(profile, scope) },
      ...(scope.kind === 'hazelcast' ? [] : [{ label: 'Open Console', onSelect: () => useWorkspaceStore.getState().openConsole(profile.id, scope) }]),
      { label: 'Refresh', onSelect: refresh },
      ...(!profile.readOnly ? [{ label: 'New key', onSelect: () => openKeys(profile, scope, 'create') }] : []),
    ];
  }

  function renderProfile(profile: ConnectionProfile): TreeNode {
    const state = connectionStates[profile.id];
    const status = state?.status ?? 'disconnected';
    const active = status === 'connected' || status === 'connecting';
    const expanded = !!term || profileOpen(profile.id) || status === 'error' || status === 'connecting';
    const selected = !selectedGroup && selectedProfileId === profile.id;
    const id = `profile:${profile.id}`;
    const toggle = () => {
      if (term) return;
      setCollapsed((previous) => {
        const next = new Map(previous);
        if (profileOpen(profile.id)) next.set(profile.id, epochs.get(profile.id));
        else next.delete(profile.id);
        return next;
      });
    };
    const edit = () => onProfile(profile.id);
    const connect = () => toggleConnection(profile);
    const actionLabel = active ? 'Disconnect' : 'Connect';
    const connectDisabled = !active && (draftDirty || draftBusy);
    const catalog = catalogById.get(profile.id);
    const toolbarScope = catalog?.scopes.find(({ scope }) => scope.kind === 'memcached'
      || (scope.kind === 'redis' && scope.database === profile.database))?.scope;
    const entry = connected.find(({ profile: item }) => item.id === profile.id);
    const refresh = () => {
      setCollapsed((previous) => { const next = new Map(previous); next.delete(profile.id); return next; });
      if (!entry) return;
      if (profile.serverType === 'memcached' && toolbarScope) refreshScope(profile, toolbarScope);
      else void refreshCatalog(entry);
    };
    const children = expanded ? [saved.rowsFor(profile.id, profile.name)] : [];
    const branch: TreeChild[] = children;
    if (expanded && state?.status === 'error') branch.push(messageRow(id + ':error', state.error.message, connect, 'Retry', true));
    if (expanded && state?.status === 'connecting') branch.push(messageRow(id + ':connecting', 'Connecting…'));
    if (expanded && entry && catalog) {
      if (catalog.catalog?.error) branch.push(messageRow(id + ':catalog-error', catalog.catalog.error, refresh, 'Retry', true));
      else if (profile.serverType === 'hazelcast' && !catalog.scopes.length) {
        branch.push(messageRow(id + ':maps', catalog.catalog?.maps ? 'No maps found' : 'Loading maps…'));
      }
      for (const { scope, label, count } of catalog.scopes) {
        if (scope.kind === 'memcached') {
          branch.push(messageRow(id + ':snapshot', 'Memcached snapshot may be incomplete.'));
          branch.push(...scopeChildren(profile, scope));
        } else if (!term || label.toLocaleLowerCase().includes(term)
          || keyMatches?.[listingKey(profile.id, unfiltered(scope))]?.length || profile.name.toLocaleLowerCase().includes(term)) {
          branch.push(scopeNode(profile, scope, label, count));
        }
      }
    }
    return {
      id, label: profile.name, description: status, expanded, selected, toggle,
      activate: () => { selectProfile(profile.id); setSelectedGroup(null); },
      title: status === 'connected' ? 'Connected. Use Disconnect to close the connection.'
        : status === 'connecting' ? 'Connecting. Use Disconnect to cancel the attempt.'
          : state?.status === 'disconnected' && state.idleSeconds
            ? `Disconnected after ${idleDuration(state.idleSeconds)} of inactivity. Use Connect to reconnect.`
            : 'Disconnected. Use Connect to open the connection.',
      children: branch,
      props: {
        draggable: true,
        onDragStart: (event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData(PROFILE_DRAG, profile.id); },
        onDragEnd: () => setDropTarget(null),
        onContextMenu: (event) => showMenu(event, [
          { label: actionLabel, disabled: connectDisabled, onSelect: connect },
          ...(status === 'connected' ? [
            { label: 'Server Summary', onSelect: () => useWorkspaceStore.getState().openSummary(profile.id) },
            ...(toolbarScope ? scopeMenu(profile, toolbarScope, refresh) : [
              { label: 'Open Keys', onSelect: () => openKeys(profile) }, { label: 'Refresh', onSelect: refresh },
            ]),
          ] : []),
          { label: 'Edit Connection…', onSelect: edit },
          { label: 'Duplicate Connection…', onSelect: () => { setError(''); setNameAction({ kind: 'duplicate-profile', profile }); } },
          { label: 'Move to Group…', disabled: !profile.groupId && groups.length === 0, onSelect: () => setMoveTarget(profile) },
          { label: 'Rename Connection…', onSelect: () => { setError(''); setNameAction({ kind: 'rename-profile', profile }); } },
          { label: 'Delete Connection…', separatorBefore: true, danger: true, onSelect: () => run(async () => {
            if (await confirmAction(`Delete profile “${profile.name}” and its password?`)) await deleteProfile(profile.id);
          }) },
        ]),
      },
      content: (focused) => <>
        <Disclosure expanded={expanded} label={profile.name} toggle={toggle} />
        <ProfileDot color={profile.color ?? 'var(--color-success)'} status={status} />
        <span className="tree-name" title={profileEndpoint(profile)}>{profile.name} <small>· {SERVER_LABELS[profile.serverType]}</small></span>
        <button type="button" className={status === 'connected' ? 'btn btn-quiet tree-connect' : 'btn tree-connect'}
          tabIndex={focused ? 0 : -1} disabled={connectDisabled}
          title={connectDisabled ? 'Save or discard profile changes to connect.' : undefined}
          onClick={(event) => { event.stopPropagation(); connect(); }}>{actionLabel}</button>
        <button type="button" className="sidebar-header-action tree-edit" aria-label={`Connection settings for ${profile.name}`}
          title="Edit connection" tabIndex={focused ? 0 : -1} onClick={(event) => { event.stopPropagation(); edit(); }}><Icon name="settings" /></button>
      </>,
    };
  }

  function refreshScope(profile: ConnectionProfile, scope: KeyScope) {
    const search = unfiltered(scope);
    const key = listingKey(profile.id, search);
    setCollapsed((previous) => { const next = new Map(previous); next.delete(profile.id); return next; });
    setScopesOpen((previous) => new Set(previous).add(key));
    setRefreshes((previous) => new Map(previous).set(key, (previous.get(key) ?? 0) + 1));
    const connection = connected.find(({ profile: item }) => item.id === profile.id);
    if (connection && scope.kind === 'redis') void refreshCatalog(connection);
  }

  function scopeNode(profile: ConnectionProfile, scope: KeyScope, label: string, count?: number | null): TreeNode {
    const key = listingKey(profile.id, unfiltered(scope));
    const expanded = !!keyMatches?.[key]?.length || scopesOpen.has(key);
    const toggle = () => {
      if (term) return;
      setScopesOpen((previous) => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    };
    const accessibleLabel = scope.kind === 'redis' ? `Database ${label}` : `Map ${label}`;
    return { id: key, label: accessibleLabel, expanded, toggle, activate: () => openKeys(profile, scope),
      title: count == null ? label : `${label} · ${formatNumber(count)} ${count === 1 ? 'key' : 'keys'}`,
      description: count == null ? undefined : `${formatNumber(count)} ${count === 1 ? 'key' : 'keys'}`,
      children: expanded ? scopeChildren(profile, scope) : undefined,
      props: { onContextMenu: (event) => showMenu(event, scopeMenu(profile, scope, () => refreshScope(profile, scope))) },
      content: () => <><Disclosure expanded={expanded} label={label} toggle={toggle} /><Icon name="database" />
        <span className="tree-name">{label}</span>{count != null && <small>{formatNumber(count)}</small>}</>,
    };
  }

  function scopeChildren(profile: ConnectionProfile, scope: KeyScope): TreeChild[] {
    const key = listingKey(profile.id, unfiltered(scope));
    const listing = listings[key] ?? emptyListing;
    const expanded = prefixes.get(key) ?? emptyPrefixes;
    const entries = term ? keyMatches?.[key] ?? emptyListing.entries : listing.prefixOrder ?? sidebarOrder(listing.entries);
    const names = sidebarKeyRows(entries, scope.kind !== 'hazelcast', expanded, !!term);
    const children: TreeChild[] = [{ id: key, keys: names, node: (row) => {
      const id = key + ':' + row.id;
      if ('group' in row) {
        const label = byteName(row.group.slice(row.offset, row.group.length - 1)) + ':';
        const open = !!term || expanded.has(row.id);
        const toggle = () => {
          if (!term) setPrefixes((previous) => new Map(previous).set(key, toggleKeyGroup(previous.get(key) ?? emptyPrefixes, row)));
        };
        return { id, label, expanded: open, toggle, activate: toggle,
          description: `${formatNumber(row.count)} loaded keys`,
          content: () => <><span className="tree-chevron"><Chevron open={open} /></span><Icon name="folder" />
            <span className="tree-name">{label}</span><small>{formatNumber(row.count)}</small></>,
        };
      }
      const name = displayName(row.entry, row.offset, true);
      const fullName = displayName(row.entry, 0, true);
      const openValue = (action?: 'delete') => useWorkspaceStore.getState().openValue(profile.id, { scope, entry: row.entry, action });
      const selected = activeTab?.connectionId === profile.id && selectedKey?.entry.binary === row.entry.binary
        && scopeKey(selectedKey.scope) === scopeKey(scope);
      return { id, label: name, title: fullName, selected, observe: { id: profile.id, scope, entry: row.entry }, activate: () => { openValue(); },
        props: { onContextMenu: (event) => showMenu(event, [
          { label: 'Open Key', onSelect: () => openValue() },
          { label: 'Copy name', onSelect: () => run(() => copyName(row.entry, scope)) },
          ...(!profile.readOnly ? [{ label: 'Delete…', danger: true, onSelect: () => openValue('delete') }] : []),
        ]) },
        content: () => <><span className="tree-chevron" /><Icon name="key" /><span className="tree-name">{name}</span></>,
      };
    } }];
    if (term) return children;
    if (listing.error) children.push(messageRow(key + ':error', listing.error, () => listingActions.refresh(key), 'Retry', true));
    else if (listing.loading || !listings[key]) children.push(messageRow(key + ':loading', 'Loading keys…'));
    else if (listing.page?.hasMore || listing.stopped) children.push(messageRow(key + ':more', 'Load more',
      () => listing.stopped ? listingActions.refresh(key) : listingActions.next(key)));
    else if (listing.page?.capped) children.push(messageRow(key + ':limit', 'Key listing limit reached'));
    else if (!entries.length) children.push(messageRow(key + ':empty', 'No keys found'));
    return children;
  }

  function renderNameDialog(action: NameAction) {
    const initialValue = action.kind === 'new-group' ? '' : action.kind === 'rename-group' ? action.group.name
      : action.kind === 'duplicate-profile' ? `${action.profile.name.slice(0, 115)} copy` : action.profile.name;
    const labels = { 'new-group': 'New Group', 'rename-group': 'Rename Group', 'rename-profile': 'Rename Connection', 'duplicate-profile': 'Duplicate Connection' };
    return <ActionDialog title={labels[action.kind]} inputLabel="Name" initialValue={initialValue}
      description={action.kind === 'duplicate-profile' ? 'The copy includes the profile settings. Enter its password separately.' : 'Enter a name.'}
      confirmLabel={action.kind === 'new-group' ? 'Create' : action.kind === 'duplicate-profile' ? 'Duplicate' : 'Rename'}
      busy={busy} error={error} onCancel={() => setNameAction(null)}
      onConfirm={(value) => run(async () => {
        setBusy(true);
        try {
          const name = value.trim();
          if (action.kind === 'new-group') await createGroup(name);
          else if (action.kind === 'rename-group') await updateGroup({ ...action.group, name });
          else {
            const copy = action.kind === 'duplicate-profile';
            await saveProfile({ ...profileFields(action.profile), name, secret: { action: copy ? 'clear' : 'keep' } }, copy ? undefined : action.profile.id);
          }
          setNameAction(null);
        } finally { setBusy(false); }
      })} />;
  }
}

function idleDuration(seconds: number) {
  const unit = seconds >= 3600 ? 'hour' : seconds >= 60 ? 'minute' : 'second';
  const count = seconds / (unit === 'hour' ? 3600 : unit === 'minute' ? 60 : 1);
  return new Intl.NumberFormat(undefined, { style: 'unit', unit, unitDisplay: 'long', maximumFractionDigits: 1 }).format(count);
}

const emptyPrefixes = new Set<string>();

function Disclosure({ expanded, label, toggle }: { expanded: boolean; label: string; toggle(): void }) {
  return <button type="button" className="tree-chevron" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
    tabIndex={-1} onClick={(event) => { event.stopPropagation(); toggle(); }}><Chevron open={expanded} /></button>;
}

function messageRow(id: string, label: string, action?: () => void, button?: string, error = false): TreeNode {
  return {
    id, label: button ? `${label} · ${button}` : label, title: label, activate: action,
    content: (active) => <>
      <span className={`tree-name tree-message${error ? ' tree-error' : ''}`} role={error ? 'alert' : undefined}>{label}</span>
      {button && <button className="btn tree-connect" tabIndex={active ? 0 : -1} type="button"
        onClick={(event) => { event.stopPropagation(); action?.(); }}>{button}</button>}
    </>,
  };
}

async function copyName(entry: KeyEntry, scope: KeyScope) {
  let text: string;
  let encoding: string;
  try {
    if (scope.kind === 'hazelcast') throw new TypeError('Serialized name');
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(entry.binary, (byte) => byte.charCodeAt(0)));
    if (/[\p{Cc}]/u.test(text)) throw new TypeError('Control bytes');
    encoding = 'Copied key name';
  } catch {
    text = btoa(entry.binary);
    encoding = 'Copied exact key bytes as Base64';
  }
  await navigator.clipboard.writeText(text);
  useToastStore.getState().show(encoding);
}

function MoveProfileDialog({ profile, groups, onMove, onClose }: {
  profile: ConnectionProfile; groups: ConnectionGroup[];
  onMove(id: string | null): Promise<void>; onClose(): void;
}) {
  const [value, setValue] = useState(profile.groupId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const id = useId();
  return createPortal(
    <div className="dialog-backdrop" onPointerDown={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
      <form className="dialog-panel" role="dialog" aria-modal="true" aria-label="Move to Group"
        onKeyDown={(event) => { if (!busy && event.key === 'Escape') onClose(); }}
        onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setError('');
          void onMove(value || null).catch((caught) => setError(errorMessage(caught))).finally(() => setBusy(false));
        }}>
        <h2>Move {profile.name}</h2>
        <div className="form-field">
          <label htmlFor={id}>Group</label>
          <select className="form-input" id={id} autoFocus value={value} onChange={(event) => setValue(event.target.value)} disabled={busy}>
            <option value="">Ungrouped</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </div>
        {error && <p className="error-banner" role="alert">{error}</p>}
        <footer className="connection-form-footer">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || value === (profile.groupId ?? '')}>Move</button>
        </footer>
      </form>
    </div>, document.body,
  );
}
