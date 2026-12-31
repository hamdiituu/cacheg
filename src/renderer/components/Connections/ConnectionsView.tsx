import { useId, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_PORTS, SERVER_LABELS, SERVER_TYPES, supportsPassword, type ConnectionFields,
  type ConnectionGroup, type ConnectionProfile, type ProfileInput, type ServerType } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { confirmAction } from '../../confirm-action.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import { ActionDialog } from '../Common/ActionDialog.js';
import { ProfileDot } from './ProfileDot.js';
import { Icon } from '../Common/Icon.js';
import { profileEndpoint, profileFields, profileInput, switchServerType } from './connection-draft.js';
import { formatNumber } from '../../format-number.js';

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
    const status = store.states[profile.id]?.status ?? 'disconnected';
    return (
      <button type="button" className="row-button connection-row" aria-current={profile.id === selected?.id || undefined}
        aria-label={profile.name} aria-description={status} key={profile.id} onClick={() => { if (profile.id !== selected?.id) onRequest(profile.id); }}>
        <span className="profile-row">
          <Icon name="connection" />
          <ProfileDot color={profile.color} status={status} />
          <strong>{profile.name}</strong>
        </span>
        <span className="profile-address">
          <span className="profile-endpoint">{profileEndpoint(profile)}</span>
          <span className="profile-status">· {status}</span>
        </span>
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
  const [busy, setBusy] = useState<'save' | 'test' | 'other' | null>(null);
  const [testId, setTestId] = useState<string>();
  const [connectionError, setConnectionError] = useState('');
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const password = useRef<HTMLInputElement>(null);
  const groupFieldId = useId();
  const connectHelpId = useId();
  const baseline = useRef(profileFields(profile));
  const portEdited = useRef(fields.port !== DEFAULT_PORTS[fields.serverType]);
  const live = useConnectionStore((store) => profile ? store.states[profile.id] : undefined);
  const { testDraft, cancelTest, connect, disconnect } = useConnectionStore.getState();
  const credentials = supportsPassword(fields.serverType);
  const active = live?.status === 'connected' || live?.status === 'connecting';
  const groupId = groups.some((group) => group.id === fields.groupId) ? fields.groupId : null;
  const originalGroupId = groups.some((group) => group.id === baseline.current.groupId) ? baseline.current.groupId : null;
  const dirty = clear || passwordEntered || JSON.stringify({ ...fields, groupId }) !== JSON.stringify({ ...baseline.current, groupId: originalGroupId });
  useLayoutEffect(() => {
    const latest = profileFields(profile);
    if (JSON.stringify(latest) === JSON.stringify(baseline.current)) return;
    baseline.current = latest;
    if (!dirty) {
      setFields(latest);
      portEdited.current = latest.port !== DEFAULT_PORTS[latest.serverType];
    }
  }, [profile, dirty]);
  useLayoutEffect(() => {
    useConnectionStore.setState({ draftDirty: dirty, draftBusy: busy !== null });
    return () => useConnectionStore.setState({ draftDirty: false, draftBusy: false });
  }, [dirty, busy]);
  const set = <K extends keyof ConnectionFields>(key: K, value: ConnectionFields[K]) => {
    setFields((previous) => ({ ...previous, [key]: value }));
    setNotice(undefined);
    setConnectionError('');
  };
  const reset = (values: ConnectionFields) => {
    setFields(values);
    portEdited.current = values.port !== DEFAULT_PORTS[values.serverType];
    setClear(false);
    setPasswordEntered(false);
    if (password.current) password.current.value = '';
  };
  const run = async (operation: () => Promise<void>, kind: NonNullable<typeof busy> = 'other') => {
    setNotice(undefined);
    setBusy(kind);
    try { await operation(); } catch (caught) {
      if (caught && typeof caught === 'object' && 'category' in caught && caught.category === 'Cancelled') return;
      const ms = caught && typeof caught === 'object' && 'durationMs' in caught ? caught.durationMs : undefined;
      setNotice({ error: true, text: errorMessage(caught) + (typeof ms === 'number' ? ` (${formatNumber(ms)} ms)` : '') });
    } finally { setBusy(null); }
  };
  const runTest = () => void run(async () => {
    const requestId = crypto.randomUUID();
    setTestId(requestId);
    try {
      const draft = profileInput({ ...fields, name: fields.name.trim() || 'Connection test', groupId }, password.current?.value ?? '', clear);
      const server = await testDraft(draft, requestId, profile?.id);
      setNotice({
        error: false,
        text: `Test succeeded in ${formatNumber(server.durationMs)} ms. ${SERVER_LABELS[server.serverType]}${server.version ? ` ${server.version}` : ''} answered.`,
      });
    } finally { setTestId(undefined); }
  }, 'test');
  const toggleConnection = async () => {
    if (!profile) return;
    setNotice(undefined);
    setConnectionError('');
    try {
      if (active) await disconnect(profile.id);
      else {
        await connect(profile.id);
        useWorkspaceStore.getState().openKeys(profile.id);
      }
    } catch (caught) {
      if (caught && typeof caught === 'object' && 'category' in caught && caught.category === 'Cancelled') return;
      if (useConnectionStore.getState().states[profile.id]?.status !== 'error') {
        setConnectionError(errorMessage(caught));
      }
    }
  };
  const failure = live?.status === 'error' && live.error.category !== 'Cancelled' ? live : undefined;
  const connectHelp = !active && dirty ? 'Save or discard profile changes to connect.' : undefined;
  return (
    <form className="connection-form" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const saved = await onSave(profileInput({ ...fields, groupId }, password.current?.value ?? '', clear));
        baseline.current = profileFields(saved);
        reset(baseline.current);
        setNotice({ error: false, text: 'Connection profile saved.' });
      }, 'save');
    }}>
      <header className="connection-form-header">
        <div>
          <h2>{profile ? 'Edit Profile' : 'New Profile'}</h2>
          {profile && <p>{profile.name}</p>}
        </div>
        {onDelete && <button className="btn btn-quiet connection-delete" type="button" disabled={busy !== null}
          onClick={() => void run(onDelete)}>Delete Profile</button>}
      </header>
      {profile && <section className="profile-fieldset" aria-label="Connection status">
        {live?.status === 'connected' ? <div role="status">
          <strong>Connected · {SERVER_LABELS[live.server.serverType]} {live.server.version ?? '(version unavailable)'}</strong>
          <div>{live.server.address}{live.server.mode ? ` · ${live.server.mode}` : ''} · {formatNumber(live.server.durationMs)} ms</div>
          <div>Connected since {new Date(live.connectedAt).toLocaleString()}</div>
        </div> : failure || connectionError ? <div role="alert" className="error-banner">
          {failure ? `${failure.error.message} (${formatNumber(failure.durationMs)} ms)` : connectionError}
        </div> : <div role="status">{live?.status === 'connecting' ? 'Connecting…' : 'Disconnected'}</div>}
        <div className="profile-connect-actions">
          <button type="button" className={active ? 'btn' : 'btn btn-primary'} disabled={!active && (dirty || busy !== null)}
            aria-describedby={connectHelp ? connectHelpId : undefined} onClick={() => void toggleConnection()}>
            {live?.status === 'connecting' ? 'Cancel Connection' : active ? 'Disconnect' : failure || connectionError ? 'Retry' : 'Connect'}
          </button>
          {connectHelp && <span id={connectHelpId}>{connectHelp}</span>}
          {!active && !connectHelp && !failure && !connectionError && <span>Connect to browse keys.</span>}
          {live?.status === 'connected' && <button type="button" className="btn"
            onClick={() => useWorkspaceStore.getState().openKeys(profile.id)}>Open Keys</button>}
        </div>
      </section>}
      <fieldset className="profile-fieldset" disabled={busy !== null}>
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
          <label className="form-field">Server type
            <select className="form-input" value={fields.serverType} onChange={(event) => {
              const type = event.target.value as ServerType;
              setFields((previous) => switchServerType(previous, type, portEdited.current));
              if (!supportsPassword(type)) {
                if (password.current) password.current.value = '';
                setPasswordEntered(false);
                setClear(false);
              }
              setNotice(undefined);
            }}>
              {SERVER_TYPES.map((type) => <option key={type} value={type}>{SERVER_LABELS[type]}</option>)}
            </select>
          </label>
          <label className="form-field">{fields.serverType === 'hazelcast' ? 'Member host' : 'Host'}
            <input className="form-input" value={fields.host} required maxLength={253} spellCheck={false} onChange={(e) => set('host', e.target.value)} />
          </label>
          <label className="form-field">Port
            <input className="form-input" type="number" value={fields.port || ''} min={1} max={65535} required onChange={(e) => { portEdited.current = true; set('port', e.target.valueAsNumber); }} />
          </label>
          {fields.serverType === 'hazelcast' && <label className="form-field">Cluster name
            <input className="form-input" value={fields.clusterName} required maxLength={255} onChange={(e) => set('clusterName', e.target.value)} />
          </label>}
          {credentials && <label className="form-field">Database number
            <input className="form-input" value={Number.isNaN(fields.database) ? '' : fields.database} type="number" min={0} max={2147483647} required
              onChange={(e) => set('database', e.target.valueAsNumber)} />
          </label>}
          <div className="actions">
            <label className="form-field">Colour
              <input className="form-input" type="color" value={fields.color ?? '#6553cb'} onChange={(e) => set('color', e.target.value)} />
            </label>
            {fields.color && <button className="btn btn-quiet" type="button" onClick={() => set('color', null)}>Reset Colour</button>}
          </div>
          <label className="profile-check"><input type="checkbox" checked={fields.readOnly} onChange={(e) => set('readOnly', e.target.checked)} /> Read-only</label>
        </div>
      </fieldset>
      {credentials && <fieldset className="profile-fieldset" disabled={busy !== null}>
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
          {fields.tls && <>
            <label className="form-field">CA file path (optional)
              <input className="form-input" value={fields.caFile ?? ''} maxLength={4096} spellCheck={false}
                onChange={(e) => set('caFile', e.target.value || null)} />
            </label>
            <label className="profile-check"><input type="checkbox" checked={fields.tlsInsecure}
              onChange={(e) => set('tlsInsecure', e.target.checked)} /> Do not verify certificate (unsafe)</label>
          </>}
          {profile?.hasSecret && <label className="profile-check"><input type="checkbox" checked={clear}
            onChange={(e) => {
              if (e.target.checked && password.current) {
                password.current.value = '';
                setPasswordEntered(false);
              }
              setClear(e.target.checked);
            }} /> Remove stored password</label>}
        </div>
      </fieldset>}
      {notice && <div role={notice.error ? 'alert' : 'status'} className={notice.error ? 'error-banner' : 'profile-success'}>{notice.text}</div>}
      <footer className="connection-form-footer">
        {dirty && <button type="button" className="btn" disabled={busy !== null} onClick={() => { reset(profileFields(profile)); setNotice(undefined); }}>Discard Changes</button>}
        {testId ? <button type="button" className="btn" onClick={() => void cancelTest(testId)}>Cancel Test</button>
          : <button type="button" className="btn" disabled={busy !== null} onClick={runTest}>Test Connection</button>}
        <button className="btn btn-primary btn-large" disabled={busy !== null} type="submit">{busy === 'save' ? 'Saving…' : 'Save Profile'}</button>
      </footer>
    </form>
  );
}
