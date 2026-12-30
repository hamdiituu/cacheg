import { useRef, useState } from 'react';
import type { ConnectionGroup, ConnectionProfile } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { useUpdatesStore } from '../../stores/updates.js';
import { CacheGBrand } from '../Brand/CacheGBrand.js';
import { Chevron, Icon } from '../Common/Icon.js';
import { SavedTree } from './SavedTree.js';

export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 520;

export function Explorer({ onProfile, updatesConfigured }: {
  onProfile(id: string | null): void;
  updatesConfigured: boolean;
}) {
  const { groups, profiles, updateGroup } = useConnectionStore();
  const open = useWorkspaceStore((state) => state.openView);
  const sidebarWidth = useWorkspaceStore((state) => state.sidebarWidth);
  const setSidebarWidth = useWorkspaceStore((state) => state.setSidebarWidth);
  const phase = useUpdatesStore((state) => state.phase);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const anchor = useRef<{ x: number; width: number } | null>(null);
  const term = search.trim().toLowerCase();
  const matches = (profile: ConnectionProfile) => [profile.name, profile.host, profile.username]
    .some((field) => field.toLowerCase().includes(term));
  return (
    <aside className="shell-sidebar" aria-label="Explorer" data-testid="explorer-sidebar"
      style={{ width: `clamp(${SIDEBAR_MIN_WIDTH}px, ${sidebarWidth}px, min(${SIDEBAR_MAX_WIDTH}px, 55vw))` }}>
      <div className="sidebar-header">
        <button type="button" className="btn btn-quiet" aria-label="Welcome" onClick={() => open('welcome')}><CacheGBrand /></button>
        <button type="button" className="btn btn-quiet" aria-label="Manage connections" onClick={() => onProfile(null)}><Icon name="connection" /></button>
      </div>
      <input className="form-input" aria-label="Search Explorer" placeholder="Filter profiles" style={{ margin: '0 8px' }}
        value={search} onChange={(event) => setSearch(event.target.value)} />
      {error && <div className="error-banner" role="alert">{error}</div>}
      <div className="sidebar-tree" role="tree" aria-label="Profiles and saved items">
        {groups.map(renderGroup)}
        {profiles.filter((profile) => !profile.groupId && matches(profile)).map((profile) => renderProfile(profile, 1))}
        <SavedTree connectionId={null} connectionLabel="workspace" level={1} />
      </div>
      <div className="sidebar-footer">
        <button type="button" className="btn btn-quiet" onClick={() => open('settings')}><Icon name="settings" /> Settings</button>
        <button type="button" className="btn btn-quiet" onClick={() => open('activity')}><Icon name="history" /> Activity Log</button>
        {updatesConfigured && <button type="button" className="btn btn-quiet" onClick={() => open('updates')}>
          <Icon name="update" /> {phase === 'available' ? 'Update available' : 'Updates'}
        </button>}
      </div>
      <div className="sidebar-resize-handle" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"
        aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={SIDEBAR_MAX_WIDTH} aria-valuenow={sidebarWidth} tabIndex={0}
        onPointerDown={(event) => {
          anchor.current = { x: event.clientX, width: event.currentTarget.parentElement?.clientWidth ?? sidebarWidth };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (anchor.current) setSidebarWidth(anchor.current.width + event.clientX - anchor.current.x);
        }}
        onLostPointerCapture={() => { anchor.current = null; }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            setSidebarWidth(sidebarWidth + (event.key === 'ArrowRight' ? 20 : -20));
          }
        }} />
    </aside>
  );

  function renderGroup(group: ConnectionGroup) {
    const members = profiles.filter((profile) => profile.groupId === group.id);
    const visible = term && group.name.toLowerCase().includes(term) ? members : members.filter(matches);
    if (term && !visible.length && !group.name.toLowerCase().includes(term)) return null;
    const expanded = !!term || !group.collapsed;
    return (
      <div key={group.id}>
        <button type="button" className="row-button explorer-tree-item" role="treeitem" aria-level={1} aria-expanded={expanded}
          onClick={() => void updateGroup({ ...group, collapsed: !group.collapsed }).catch((caught) => setError(errorMessage(caught)))}>
          <Chevron open={expanded} /> <Icon name="folder" /> {group.name}
        </button>
        {expanded && <div className="tree-branch" role="group">{visible.map((profile) => renderProfile(profile, 2))}</div>}
      </div>
    );
  }

  function renderProfile(profile: ConnectionProfile, level: number) {
    return (
      <div key={profile.id}>
        <button type="button" className="row-button explorer-tree-item" role="treeitem" aria-level={level}
          onClick={() => onProfile(profile.id)}>
          <span className="profile-dot" style={{ background: profile.color ?? undefined }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{profile.name}</span>
        </button>
        <div className="tree-branch" role="group">
          <SavedTree connectionId={profile.id} connectionLabel={profile.name} level={level + 1} />
        </div>
      </div>
    );
  }
}
