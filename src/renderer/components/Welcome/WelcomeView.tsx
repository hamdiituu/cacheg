import { useWorkspaceStore } from '../../stores/workspace.js';
import { useConnectionStore } from '../../stores/connections.js';
import { CacheGBrand } from '../Brand/CacheGBrand.js';
import { Icon } from '../Common/Icon.js';
import { LATEST_RELEASE } from '../../release-notes.js';

export function WelcomeView({ onProfile }: { onProfile(id: string | null): void }) {
  const open = useWorkspaceStore((state) => state.openView);
  const openNote = useWorkspaceStore((state) => state.openNote);
  const profiles = useConnectionStore((state) => state.profiles);
  const recent = [...profiles].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
  return (
    <main className="surface" data-testid="welcome-view">
      <div className="surface-content">
        <CacheGBrand size="hero" testId="welcome-cacheg-brand" />
        <h1 style={{ marginTop: 22 }}>Welcome to CacheG</h1>
        <div className="actions" style={{ marginBottom: 22 }}>
          <button type="button" className="btn btn-primary" onClick={() => onProfile(null)}><Icon name="connection" /> New connection profile</button>
          <button type="button" className="btn" onClick={openNote}><Icon name="notes" /> New note</button>
        </div>
        <section className="surface-card">
          <h2>Recent profiles</h2>
          {recent.length === 0 ? <p>No connection profiles yet.</p> : recent.map((profile) => (
            <button key={profile.id} type="button" className="row-button" onClick={() => onProfile(profile.id)}>
              <Icon name="connection" /> {profile.name}
            </button>
          ))}
        </section>
        <div className="actions">
          <button type="button" className="btn btn-quiet" onClick={() => open('release-notes')}>Release Notes</button>
          <span style={{ color: 'var(--color-text-muted)' }}>v{LATEST_RELEASE.version}</span>
        </div>
      </div>
    </main>
  );
}
