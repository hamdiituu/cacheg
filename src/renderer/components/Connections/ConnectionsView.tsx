import { useRef, useState } from 'react';
import type { ConnectionFields, ConnectionGroup, ConnectionProfile } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { confirmAction } from '../../confirm-action.js';
import { useConnectionStore } from '../../stores/connections.js';
import { ActionDialog } from '../Common/ActionDialog.js';
import { profileFields, profileInput } from './connection-draft.js';

export function ConnectionsView({ selectedId, onSelect }: {
  selectedId: string | null;
  onSelect(id: string | null): void;
}) {
  const store = useConnectionStore();
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [groupDialog, setGroupDialog] = useState<ConnectionGroup | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(0);
  const selected = store.profiles.find((profile) => profile.id === selectedId);
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await operation(); } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };
  const term = search.trim().toLowerCase();
  const matches = (profile: ConnectionProfile, group?: ConnectionGroup) => (
    [profile.name, profile.host, profile.username, group?.name].some((field) => field?.toLowerCase().includes(term))
  );

  return (
    <main className="surface" data-testid="connections-view">
      <div className="surface-content">
        <h1>Connections</h1>
        <div className="actions" style={{ marginBottom: 12 }}>
          <button type="button" className="btn btn-primary" onClick={() => { onSelect(null); setDraft(draft + 1); }}>New Profile</button>
          <button type="button" className="btn" onClick={() => setGroupDialog('new')}>New Group</button>
          <input className="form-input" aria-label="Search connections" placeholder="Search connections" value={search}
            onChange={(event) => setSearch(event.target.value)} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1fr) minmax(0, 2fr)', gap: 12, alignItems: 'start' }}>
          <section aria-label="Profiles and groups" className="surface-card" style={{ padding: 8 }}>
            {store.error && <p role="alert">{store.error}</p>}
            {!store.profiles.length && !store.groups.length && <p>No profiles yet.</p>}
            {store.profiles.filter((profile) => !profile.groupId && matches(profile)).map(renderProfile)}
            {store.groups.map((group) => {
              const profiles = store.profiles.filter((profile) => profile.groupId === group.id && matches(profile, group));
              if (!profiles.length && !group.name.toLowerCase().includes(term)) return null;
              return (
                <div key={group.id} style={{ marginBottom: 8 }}>
                  <strong>{group.name}</strong>
                  <div className="actions">
                    <button type="button" className="btn btn-quiet" aria-label={`Rename group ${group.name}`} onClick={() => setGroupDialog(group)}>Rename</button>
                    <button type="button" className="btn btn-quiet" aria-label={`Delete group ${group.name}`} disabled={busy}
                      onClick={() => void run(async () => {
                        if (await confirmAction(`Delete group “${group.name}”? Its profiles will move to the ungrouped list.`)) {
                          await store.deleteGroup(group.id);
                        }
                      })}>Delete</button>
                  </div>
                  {profiles.map(renderProfile)}
                </div>
              );
            })}
          </section>
          <ProfileForm key={selected?.id ?? `draft-${draft}`} profile={selected} groups={store.groups}
            onSave={async (input) => { const saved = await store.saveProfile(input, selected?.id); onSelect(saved.id); }}
            onDelete={selected && (async () => {
              if (await confirmAction(`Delete profile “${selected.name}” and its password?`)) {
                await store.deleteProfile(selected.id);
                onSelect(null);
              }
            })} />
        </div>
        {error && <div className="error-banner" role="alert">{error}</div>}
      </div>
      {groupDialog && (
        <ActionDialog
          title={groupDialog === 'new' ? 'New Group' : 'Rename Group'}
          description="Give the group a name."
          inputLabel="Group name"
          initialValue={groupDialog === 'new' ? '' : groupDialog.name}
          confirmLabel={groupDialog === 'new' ? 'Create Group' : 'Rename Group'}
          busy={busy} error={error || null}
          onCancel={() => { if (!busy) { setGroupDialog(null); setError(''); } }}
          onConfirm={(value) => void run(async () => {
            if (groupDialog === 'new') await store.createGroup(value.trim());
            else await store.updateGroup({ ...groupDialog, name: value.trim() });
            setGroupDialog(null);
          })}
        />
      )}
    </main>
  );

  function renderProfile(profile: ConnectionProfile) {
    return (
      <button type="button" className="row-button" aria-current={profile.id === selectedId || undefined}
        key={profile.id} onClick={() => onSelect(profile.id)}>
        <span className="profile-dot" style={{ background: profile.color ?? undefined }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{profile.name}</span>
      </button>
    );
  }
}

function ProfileForm({ profile, groups, onSave, onDelete }: {
  profile?: ConnectionProfile;
  groups: ConnectionGroup[];
  onSave(input: ReturnType<typeof profileInput>): Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [fields, setFields] = useState(() => profileFields(profile));
  const [clear, setClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const password = useRef<HTMLInputElement>(null);
  const set = <K extends keyof ConnectionFields>(key: K, value: ConnectionFields[K]) => setFields((previous) => ({ ...previous, [key]: value }));
  const run = async (operation: () => Promise<void>) => {
    setError('');
    setBusy(true);
    try { await operation(); } catch (caught) { setError(errorMessage(caught)); }
    finally { setBusy(false); }
  };
  return (
    <form className="surface-card" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const groupId = groups.some((group) => group.id === fields.groupId) ? fields.groupId : null;
        const { secret, ...values } = profileInput({ ...fields, groupId }, password.current?.value ?? '', clear);
        await onSave({ ...values, secret });
        setFields(values);
        if (password.current) password.current.value = '';
        setClear(false);
      });
    }}>
      <h2>{profile ? 'Edit Profile' : 'New Profile'}</h2>
      <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="form-grid">
          <label className="form-field field-wide">Name
            <input className="form-input" value={fields.name} required maxLength={120} onChange={(e) => set('name', e.target.value)} />
          </label>
          <label className="form-field">Host
            <input className="form-input" value={fields.host} required maxLength={253} onChange={(e) => set('host', e.target.value)} />
          </label>
          <label className="form-field">Port
            <input className="form-input" type="number" value={fields.port || ''} min={1} max={65535} required onChange={(e) => set('port', e.target.valueAsNumber)} />
          </label>
          <label className="form-field">Username
            <input className="form-input" autoComplete="off" value={fields.username} maxLength={255} onChange={(e) => set('username', e.target.value)} />
          </label>
          <label className="form-field">Password
            <input className="form-input" ref={password} type="password" autoComplete="new-password" maxLength={4096}
              placeholder={profile?.hasSecret ? 'Password stored' : undefined} disabled={clear} />
          </label>
          {profile?.hasSecret && <label className="field-wide"><input type="checkbox" checked={clear} onChange={(e) => setClear(e.target.checked)} /> Remove stored password</label>}
          <label className="form-field">Group
            <select className="form-input" value={fields.groupId ?? ''} onChange={(e) => set('groupId', e.target.value || null)}>
              <option value="">Ungrouped</option>
              {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
            </select>
          </label>
          <label className="form-field">Colour
            <input className="form-input" type="color" value={fields.color ?? '#6553cb'} onChange={(e) => set('color', e.target.value)} />
          </label>
          <label><input type="checkbox" checked={fields.tls} onChange={(e) => set('tls', e.target.checked)} /> TLS</label>
          <label><input type="checkbox" checked={fields.readOnly} onChange={(e) => set('readOnly', e.target.checked)} /> Read-only</label>
        </div>
        <div className="actions" style={{ marginTop: 15 }}>
          <button className="btn btn-primary" type="submit">{busy ? 'Saving…' : 'Save Profile'}</button>
          {onDelete && <button className="btn btn-danger" type="button" onClick={() => void run(onDelete)}>Delete Profile</button>}
          {fields.color && <button className="btn btn-quiet" type="button" onClick={() => set('color', null)}>Reset Colour</button>}
        </div>
      </fieldset>
      {error && <div className="error-banner" role="alert">{error}</div>}
    </form>
  );
}
