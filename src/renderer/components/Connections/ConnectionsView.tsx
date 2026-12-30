import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionFields, ConnectionGroup, ConnectionProfile, ProfileInput } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { confirmAction } from '../../confirm-action.js';
import { useConnectionStore } from '../../stores/connections.js';
import { ActionDialog } from '../Common/ActionDialog.js';
import { Icon } from '../Common/Icon.js';
import { profileAddress, profileFields, profileInput } from './connection-draft.js';

export function ConnectionsView({ target, onRequest, onSelect }: {
  target: { id: string | null; creating: boolean; revision: number };
  onRequest(id: string | null, creating?: boolean): void;
  onSelect(id: string | null): void;
}) {
  const store = useConnectionStore();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [groupDialog, setGroupDialog] = useState<ConnectionGroup | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const selected = store.profiles.find((profile) => profile.id === target.id);
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await operation(); } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };
  const term = search.trim().toLocaleLowerCase();
  const groupFilter = store.groups.some((group) => group.id === filter) || filter === 'ungrouped' ? filter : 'all';
  const visible = store.profiles.filter((profile) =>
    [profile.name, profile.host, profile.username, store.groups.find((group) => group.id === profile.groupId)?.name]
      .some((field) => field?.toLocaleLowerCase().includes(term)));
  const listCount = visible.filter((profile) => groupFilter === 'all'
    || (groupFilter === 'ungrouped' ? !profile.groupId : profile.groupId === groupFilter)).length;

  return (
    <div className="connections-layout" data-testid="connections-view">
      <aside className="connections-master" aria-label="Profiles and groups">
        <header className="connections-header">
          <h1>Connections</h1>
          <div className="actions">
            <button type="button" className="btn" onClick={() => onRequest(null, true)}><Icon name="plus" /> New Profile</button>
            <button type="button" className="btn" onClick={() => { setError(''); setGroupDialog('new'); }}><Icon name="folder" /> New Group</button>
          </div>
          <input className="form-input" aria-label="Search connections" placeholder="Search connections"
            value={search} onChange={(event) => setSearch(event.target.value)} />
          <select className="form-input" aria-label="Filter by group" value={groupFilter} onChange={(event) => setFilter(event.target.value)}>
            <option value="all">All groups</option>
            <option value="ungrouped">Ungrouped</option>
            {store.groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </header>
        <div className="connections-list">
          {(store.error || error) && !groupDialog && <p role="alert" className="error-banner">{store.error ?? error}</p>}
          {(groupFilter === 'all' || groupFilter === 'ungrouped') && visible.filter((profile) => !profile.groupId).map(renderProfile)}
          {store.groups.filter((group) => groupFilter === 'all' || groupFilter === group.id).map((group) => {
            const members = visible.filter((profile) => profile.groupId === group.id);
            if (!members.length && !group.name.toLocaleLowerCase().includes(term)) return null;
            return (
              <section key={group.id}>
                <div className="connections-group">
                  <Icon name="folder" />
                  <strong title={group.name}>{group.name}</strong>
                  <button type="button" className="sidebar-header-action" title={`Rename group ${group.name}`}
                    aria-label={`Rename group ${group.name}`} onClick={() => { setError(''); setGroupDialog(group); }}><Icon name="edit" /></button>
                  <button type="button" className="sidebar-header-action" title={`Delete group ${group.name}`}
                    aria-label={`Delete group ${group.name}`} disabled={busy}
                    onClick={() => void run(async () => {
                      if (await confirmAction(`Delete group “${group.name}”? Its profiles will move to the ungrouped list.`)) {
                        await store.deleteGroup(group.id);
                      }
                    })}><Icon name="trash" /></button>
                </div>
                {members.map(renderProfile)}
              </section>
            );
          })}
          {!listCount && <p className="connections-empty">{store.profiles.length ? 'No connections match this search.' : 'No saved connections yet.'}</p>}
        </div>
      </aside>
      <main className="connections-detail">
        {selected || target.creating ? (
          <ProfileForm key={target.revision} profile={selected} groups={store.groups}
            onSave={async (input) => {
              const saved = await store.saveProfile(input, selected?.id);
              if (!selected) onSelect(saved.id);
              return saved;
            }}
            onDelete={selected && (async () => {
              if (await confirmAction(`Delete profile “${selected.name}” and its password?`)) {
                await store.deleteProfile(selected.id);
                onSelect(null);
              }
            })} />
        ) : (
          <div className="connections-empty-detail">
            <Icon name="connection" size={28} />
            <h2>Select a connection profile</h2>
            <button type="button" className="btn btn-primary btn-large" onClick={() => onRequest(null, true)}>Add a connection</button>
          </div>
        )}
      </main>
      {groupDialog && (
        <ActionDialog title={groupDialog === 'new' ? 'New Group' : 'Rename Group'} description="Give the group a name."
          inputLabel="Group name" initialValue={groupDialog === 'new' ? '' : groupDialog.name}
          confirmLabel={groupDialog === 'new' ? 'Create Group' : 'Rename Group'} busy={busy} error={error || null}
          onCancel={() => { if (!busy) setGroupDialog(null); }}
          onConfirm={(value) => void run(async () => {
            if (groupDialog === 'new') await store.createGroup(value.trim());
            else await store.updateGroup({ ...groupDialog, name: value.trim() });
            setGroupDialog(null);
          })} />
      )}
    </div>
  );

  function renderProfile(profile: ConnectionProfile) {
    return (
      <button type="button" className="row-button connection-row" aria-current={profile.id === selected?.id || undefined}
        aria-label={profile.name} key={profile.id} onClick={() => { if (profile.id !== selected?.id) onRequest(profile.id); }}>
        <span className="profile-row">
          <Icon name="connection" />
          <span className="profile-dot" style={{ borderColor: profile.color ?? undefined }} />
          <strong>{profile.name}</strong>
        </span>
        <span className="profile-address">{profileAddress(profile)}</span>
      </button>
    );
  }
}

function ProfileForm({ profile, groups, onSave, onDelete }: {
  profile?: ConnectionProfile;
  groups: ConnectionGroup[];
  onSave(input: ProfileInput): Promise<ConnectionProfile>;
  onDelete?: () => Promise<void>;
}) {
  const [fields, setFields] = useState(() => profileFields(profile));
  const [clear, setClear] = useState(false);
  const [passwordEntered, setPasswordEntered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const password = useRef<HTMLInputElement>(null);
  const groupFieldId = useId();
  const baseline = useRef(profileFields(profile));
  const groupId = groups.some((group) => group.id === fields.groupId) ? fields.groupId : null;
  const originalGroupId = groups.some((group) => group.id === baseline.current.groupId) ? baseline.current.groupId : null;
  const dirty = clear || passwordEntered || JSON.stringify({ ...fields, groupId }) !== JSON.stringify({ ...baseline.current, groupId: originalGroupId });
  useLayoutEffect(() => {
    const latest = profileFields(profile);
    if (JSON.stringify(latest) === JSON.stringify(baseline.current)) return;
    baseline.current = latest;
    if (!dirty) setFields(latest);
  }, [profile, dirty]);
  useLayoutEffect(() => {
    useConnectionStore.setState({ draftDirty: dirty, draftBusy: busy });
    return () => useConnectionStore.setState({ draftDirty: false, draftBusy: false });
  }, [dirty, busy]);
  const set = <K extends keyof ConnectionFields>(key: K, value: ConnectionFields[K]) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setNotice(undefined);
  };
  const reset = (values: ConnectionFields) => {
    setFields(values);
    setClear(false);
    setPasswordEntered(false);
    if (password.current) password.current.value = '';
  };
  const run = async (operation: () => Promise<void>) => {
    setNotice(undefined);
    setBusy(true);
    try { await operation(); } catch (caught) { setNotice({ error: true, text: errorMessage(caught) }); }
    finally { setBusy(false); }
  };
  return (
    <form className="connection-form" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const saved = await onSave(profileInput({ ...fields, groupId }, password.current?.value ?? '', clear));
        baseline.current = profileFields(saved);
        reset(baseline.current);
        setNotice({ error: false, text: 'Connection profile saved.' });
      });
    }}>
      <header className="connection-form-header">
        <div>
          <h2>{profile ? 'Edit Profile' : 'New Profile'}</h2>
          {profile && <p>{profile.name}</p>}
        </div>
        {onDelete && <button className="btn btn-quiet connection-delete" type="button" disabled={busy}
          onClick={() => void run(onDelete)}>Delete Profile</button>}
      </header>
      <fieldset className="profile-fieldset" disabled={busy}>
        <legend>General</legend>
        <div className="form-grid">
          <label className="form-field">Name
            <input className="form-input" value={fields.name} required maxLength={120} onChange={(e) => set('name', e.target.value)} />
          </label>
          <div className="form-field">
            <label htmlFor={groupFieldId}>Group</label>
            <select id={groupFieldId} className="form-input" value={groupId ?? ''} onChange={(e) => set('groupId', e.target.value || null)}>
              <option value="">Ungrouped</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
          </div>
          <label className="form-field">Host
            <input className="form-input" value={fields.host} required maxLength={253} spellCheck={false} onChange={(e) => set('host', e.target.value)} />
          </label>
          <label className="form-field">Port
            <input className="form-input" type="number" value={fields.port || ''} min={1} max={65535} required onChange={(e) => set('port', e.target.valueAsNumber)} />
          </label>
          <div className="actions">
            <label className="form-field">Colour
              <input className="form-input" type="color" value={fields.color ?? '#6553cb'} onChange={(e) => set('color', e.target.value)} />
            </label>
            {fields.color && <button className="btn btn-quiet" type="button" onClick={() => set('color', null)}>Reset Colour</button>}
          </div>
          <label className="profile-check"><input type="checkbox" checked={fields.readOnly} onChange={(e) => set('readOnly', e.target.checked)} /> Read-only</label>
        </div>
      </fieldset>
      <fieldset className="profile-fieldset" disabled={busy}>
        <legend>Security</legend>
        <div className="form-grid">
          <label className="form-field">Username
            <input className="form-input" autoComplete="off" value={fields.username} maxLength={255} onChange={(e) => set('username', e.target.value)} />
          </label>
          <label className="form-field">Password
            <input className="form-input" ref={password} type="password" autoComplete="new-password" maxLength={4096}
              onChange={(event) => setPasswordEntered(event.currentTarget.value.length > 0)}
              placeholder={profile?.hasSecret ? 'Password stored' : undefined} disabled={clear} />
          </label>
          <label className="profile-check"><input type="checkbox" checked={fields.tls} onChange={(e) => set('tls', e.target.checked)} /> TLS</label>
          {profile?.hasSecret && <label className="profile-check"><input type="checkbox" checked={clear}
            onChange={(e) => {
              if (e.target.checked && password.current) {
                password.current.value = '';
                setPasswordEntered(false);
              }
              setClear(e.target.checked);
            }} /> Remove stored password</label>}
        </div>
      </fieldset>
      {notice && <div role={notice.error ? 'alert' : 'status'} className={notice.error ? 'error-banner' : 'profile-success'}>{notice.text}</div>}
      <footer className="connection-form-footer">
        {dirty && <button type="button" className="btn" disabled={busy} onClick={() => { reset(profileFields(profile)); setNotice(undefined); }}>Discard Changes</button>}
        <button className="btn btn-primary btn-large" disabled={busy} type="submit">{busy ? 'Saving…' : 'Save Profile'}</button>
      </footer>
    </form>
  );
}
