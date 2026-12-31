import { useWorkspaceStore } from '../../stores/workspace.js';
import { useConnectionStore } from '../../stores/connections.js';
import { CacheGBrand } from '../Brand/CacheGBrand.js';
import { Icon, type IconName } from '../Common/Icon.js';
import { LATEST_RELEASE } from '../../release-notes.js';
import { theme } from '../../theme.js';
import { SEARCH_SHORTCUT } from '../../keyboard-shortcut.js';
import { useCommandPaletteStore } from '../../stores/command-palette.js';
import { profileEndpoint } from '../Connections/connection-draft.js';

const c = theme.colors;
const heading = { fontSize: 13, fontWeight: 600, margin: '0 0 8px', color: c.textMuted };
const row = { borderBottom: `1px solid ${c.border}`, borderRadius: 0, padding: '11px 8px' };

export function WelcomeView({ onProfile }: { onProfile(id: string | null, creating?: boolean): void }) {
  const open = useWorkspaceStore((state) => state.openView);
  const openNote = useWorkspaceStore((state) => state.openNote);
  const search = useCommandPaletteStore((state) => state.open);
  const profiles = useConnectionStore((state) => state.profiles);
  const draftPending = useConnectionStore((state) => state.draftDirty || state.draftBusy);
  const recent = [...profiles].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 6);
  const shortcuts: Array<{ name: string; icon: IconName; shortcut?: string; run(): void }> = [
    { name: 'New note', icon: 'notes', shortcut: 'Cmd/Ctrl+N', run: openNote },
    { name: 'Command Palette', icon: 'search', shortcut: SEARCH_SHORTCUT, run: search },
    { name: 'Activity Log', icon: 'history', run: () => open('activity') },
    { name: 'Settings', icon: 'settings', shortcut: 'Cmd/Ctrl+,', run: () => open('settings') },
  ];
  return (
    <div className="surface" data-testid="welcome-view">
      <main style={{ width: 'min(920px, calc(100% - 56px))', margin: '0 auto', padding: '36px 0 40px' }}>
        <CacheGBrand size="hero" testId="welcome-cacheg-brand" />
        <h1 style={{ fontSize: 20, lineHeight: 1.3, margin: '26px 0 14px' }}>Welcome to CacheG</h1>
        <div className="actions" style={{ marginBottom: 32 }}>
          <button type="button" className="btn btn-primary btn-large" onClick={() => onProfile(null, true)}>New connection profile</button>
          {recent.length > 0 && <button type="button" className="btn btn-large" onClick={() => open('connections')}>Open Connections</button>}
          <button type="button" className="btn btn-quiet btn-large" aria-label="Release Notes" onClick={() => open('release-notes')}>
            What’s New in {LATEST_RELEASE.version}
          </button>
        </div>
        <section style={{ marginBottom: 32 }}>
          <h2 style={heading}>Recent profiles</h2>
          {!recent.length && <p style={{ color: c.textFaint, fontSize: 12 }}>No connection profiles yet.</p>}
          {recent.length > 0 && (
            <div style={{ borderTop: `1px solid ${c.border}` }}>
              {recent.map((profile) => (
                <button type="button" key={profile.id} className="row-button" disabled={draftPending}
                  title={draftPending ? 'Save or discard profile changes to connect.' : undefined} onClick={() => {
                  const store = useConnectionStore.getState();
                  store.selectProfile(profile.id);
                  void store.connect(profile.id).then(() => useWorkspaceStore.getState().openKeys(profile.id), () => {});
                }} style={row}>
                  <span className="profile-row">
                    <span className="profile-dot" style={{ borderColor: profile.color ?? undefined }} />
                    <strong>{profile.name}</strong>
                    <span style={{ color: c.textMuted, fontFamily: 'var(--font-mono)', fontSize: 12 }}>{profileEndpoint(profile)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
        <section>
          <h2 style={heading}>Shortcuts</h2>
          <div style={{ borderTop: `1px solid ${c.border}` }}>
            {shortcuts.map((action) => (
              <button type="button" className="row-button" key={action.name} onClick={action.run}
                style={{ ...row, display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
                <Icon name={action.icon} />
                <span style={{ flex: 1 }}>{action.name}</span>
                {action.shortcut && <kbd style={{ color: c.textMuted }} aria-hidden="true">{action.shortcut}</kbd>}
              </button>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
