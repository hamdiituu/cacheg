import { useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ConnectionGroup, ConnectionProfile } from '../../../shared/domain/index.js';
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
import { SavedTree } from './SavedTree.js';

const SIDEBAR_MIN_WIDTH = 180;
const SIDEBAR_MAX_WIDTH = 520;
const PROFILE_DRAG = 'application/x-cacheg-profile';

type NameAction =
  | { kind: 'new-group' }
  | { kind: 'rename-group'; group: ConnectionGroup }
  | { kind: 'rename-profile' | 'duplicate-profile'; profile: ConnectionProfile };

export function Explorer({ onProfile, selectedProfile, updatesConfigured }: {
  onProfile(id: string | null, creating?: boolean): void;
  selectedProfile: string | null;
  updatesConfigured: boolean;
}) {
  const { groups, profiles, updateGroup, createGroup, deleteGroup, saveProfile, deleteProfile, loading, error: loadError } = useConnectionStore();
  const open = useWorkspaceStore((state) => state.openView);
  const connectionStates = useConnectionStore((state) => state.states);
  const sidebarWidth = useWorkspaceStore((state) => state.sidebarWidth);
  const setSidebarWidth = useWorkspaceStore((state) => state.setSidebarWidth);
  const phase = useUpdatesStore((state) => state.phase);
  const { folders, items } = useSavedLibraryStore();
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [nameAction, setNameAction] = useState<NameAction | null>(null);
  const [moveTarget, setMoveTarget] = useState<ConnectionProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const anchor = useRef<{ x: number; width: number } | null>(null);
  const term = search.trim().toLocaleLowerCase();
  const matches = (profile: ConnectionProfile) => (
    [profile.name, profile.host, profile.username].some((field) => field.toLocaleLowerCase().includes(term))
    || folders.some((folder) => folder.connectionId === profile.id && folder.name.toLocaleLowerCase().includes(term))
    || items.some((item) => item.connectionId === profile.id && [item.name, ...item.tags].join(' ').toLocaleLowerCase().includes(term))
  );
  const ungrouped = profiles.filter((profile) => !profile.groupId && matches(profile));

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
      <div className="sidebar-tree" role="tree" aria-label="Profiles and saved items">
        {loading && !profiles.length && !groups.length && <p className="explorer-empty" role="status">Loading connections…</p>}
        {!loading && !profiles.length && !groups.length && (
          <div className="explorer-empty">
            <p>Add a connection to organize its profile and saved notes here.</p>
            <button type="button" className="btn" onClick={() => onProfile(null, true)}><Icon name="plus" /> Add a connection</button>
          </div>
        )}
        {groups.map(renderGroup)}
        {ungrouped.map((profile) => renderProfile(profile, 1))}
        <SavedTree connectionId={null} connectionLabel="workspace" level={1} search={term} rootLabel="Saved" />
      </div>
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

  function renderGroup(group: ConnectionGroup) {
    const members = profiles.filter((profile) => profile.groupId === group.id);
    const groupMatches = group.name.toLocaleLowerCase().includes(term);
    const visible = groupMatches ? members : members.filter(matches);
    if (!groupMatches && !visible.length) return null;
    const expanded = !!term || !group.collapsed;
    const toggle = () => { if (!term) run(() => updateGroup({ ...group, collapsed: expanded })); };
    const key = `group:${group.id}`;
    return (
      <div key={group.id}>
        <div className="explorer-tree-item" role="treeitem" aria-label={group.name} aria-level={1}
          tabIndex={0} aria-expanded={expanded} aria-selected={selectedGroup === group.id} data-tree-node-key={key}
          data-drop-target={dropTarget === group.id || undefined}
          onClick={() => { setSelectedGroup(group.id); toggle(); }}
          onKeyDown={(event) => treeKeys(event, expanded, toggle)}
          onContextMenu={(event) => showMenu(event, [
            { label: 'Rename Group…', onSelect: () => { setError(''); setNameAction({ kind: 'rename-group', group }); } },
            { label: 'Delete Group…', danger: true, onSelect: () => run(async () => {
              if (await confirmAction(`Delete group “${group.name}”? Its profiles will move to the ungrouped list.`)) await deleteGroup(group.id);
            }) },
          ])}
          {...groupDropProps(group.id)}>
          <span className="tree-chevron"><Chevron open={expanded} /></span>
          <Icon name="folder" />
          <span className="tree-name">{group.name}</span>
        </div>
        {expanded && <div className="tree-branch" role="group">{visible.map((profile) => renderProfile(profile, 2, key))}</div>}
      </div>
    );
  }

  function renderProfile(profile: ConnectionProfile, level: number, parentKey?: string) {
    const expanded = !!term || !collapsed.has(profile.id);
    const selected = selectedProfile === profile.id;
    const status = connectionStates[profile.id]?.status ?? 'disconnected';
    const key = `profile:${profile.id}`;
    const toggle = () => {
      if (term) return;
      setCollapsed((previous) => {
        const next = new Set(previous);
        if (expanded) next.add(profile.id);
        else next.delete(profile.id);
        return next;
      });
    };
    const edit = () => { if (!selected) onProfile(profile.id); else open('connections'); };
    return (
      <div key={profile.id}>
        <div className="explorer-tree-item" role="treeitem" aria-label={profile.name} aria-description={status} aria-level={level}
          aria-expanded={expanded} aria-selected={selected} data-tree-node-key={key} data-tree-parent-key={parentKey}
          title={profileEndpoint(profile)} tabIndex={0} draggable
          onClick={edit} onKeyDown={(event) => treeKeys(event, expanded, toggle, edit)}
          onDragStart={(event) => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData(PROFILE_DRAG, profile.id); }}
          onDragEnd={() => setDropTarget(null)}
          onContextMenu={(event) => showMenu(event, [
            ...(status === 'connected'
              ? [{ label: 'Open Keys', onSelect: () => useWorkspaceStore.getState().openKeys(profile.id) }] : []),
            { label: 'Edit Connection…', onSelect: edit },
            { label: 'Duplicate Connection…', onSelect: () => { setError(''); setNameAction({ kind: 'duplicate-profile', profile }); } },
            { label: 'Move to Group…', disabled: !profile.groupId && groups.length === 0, onSelect: () => setMoveTarget(profile) },
            { label: 'Rename Connection…', onSelect: () => { setError(''); setNameAction({ kind: 'rename-profile', profile }); } },
            { label: 'Delete Connection…', separatorBefore: true, danger: true, onSelect: () => run(async () => {
              if (await confirmAction(`Delete profile “${profile.name}” and its password?`)) await deleteProfile(profile.id);
            }) },
          ])}>
          <button type="button" className="tree-chevron" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${profile.name}`}
            tabIndex={-1} onClick={(event) => { event.stopPropagation(); toggle(); }}><Chevron open={expanded} /></button>
          <Icon name="connection" />
          <ProfileDot color={profile.color} status={status} />
          <span className="tree-name">{profile.name} <small>· {SERVER_LABELS[profile.serverType]}</small></span>
          <button type="button" className="sidebar-header-action tree-edit" aria-label={`Edit ${profile.name}`}
            onClick={(event) => { event.stopPropagation(); edit(); }}><Icon name="settings" /></button>
        </div>
        {expanded && <div className="tree-branch" role="group">
          <SavedTree connectionId={profile.id} connectionLabel={profile.name} level={level + 1} search={term} parentTreeKey={key} />
        </div>}
      </div>
    );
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

function treeKeys(event: React.KeyboardEvent<HTMLElement>, expanded: boolean, toggle: () => void, activate = toggle) {
  if (event.target !== event.currentTarget) return;
  const row = event.currentTarget;
  const tree = row.closest('[role="tree"]');
  const rows = Array.from(tree?.querySelectorAll<HTMLElement>('[data-tree-node-key]') ?? []);
  const index = rows.indexOf(row);
  switch (event.key) {
    case 'Enter': case ' ': activate(); break;
    case 'ArrowDown': rows[index + 1]?.focus(); break;
    case 'ArrowUp': rows[index - 1]?.focus(); break;
    case 'Home': rows[0]?.focus(); break;
    case 'End': rows.at(-1)?.focus(); break;
    case 'ArrowRight':
      if (!expanded) toggle();
      else rows.find((item) => item.dataset.treeParentKey === row.dataset.treeNodeKey)?.focus();
      break;
    case 'ArrowLeft':
      if (expanded) toggle();
      else rows.find((item) => item.dataset.treeNodeKey === row.dataset.treeParentKey)?.focus();
      break;
    default: return;
  }
  event.preventDefault();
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
