import { useState } from 'react';
import { useSettingsStore } from '../../stores/settings.js';
import { useWorkspaceStore } from '../../stores/workspace.js';

export function SettingsView({ updatesConfigured }: { updatesConfigured: boolean }) {
  const store = useSettingsStore();
  const { settings } = store;
  const open = useWorkspaceStore((state) => state.openView);
  return (
    <main className="surface" data-testid="settings-view">
      <div className="surface-content">
        <h1>Settings</h1>
        {store.error && <p role="alert" className="error-banner">{store.error}</p>}
        <section className="surface-card">
          <h2>Appearance</h2>
          <label className="form-field">Theme
            <select className="form-input" value={settings.theme}
              onChange={(event) => void store.setTheme(event.target.value as typeof settings.theme)}>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="system">System</option>
            </select>
          </label>
        </section>
        <section className="surface-card">
          <h2>Note editor</h2>
          <div className="form-grid">
            <NumberSetting label="Font size" value={settings.editor.fontSize} min={8} max={72} save={store.setEditorFontSize} />
            <NumberSetting label="Tab size" value={settings.editor.tabSize} min={1} max={16} save={(tabSize) => store.setEditor({ tabSize })} />
            <label><input type="checkbox" checked={settings.editor.mouseWheelZoom}
              onChange={(event) => void store.setEditorMouseWheelZoom(event.target.checked)} /> Mouse wheel font zoom</label>
            <label><input type="checkbox" checked={settings.editor.wordWrap}
              onChange={(event) => void store.setEditor({ wordWrap: event.target.checked })} /> Word wrap</label>
            <label><input type="checkbox" checked={settings.editor.minimap}
              onChange={(event) => void store.setEditor({ minimap: event.target.checked })} /> Minimap</label>
          </div>
        </section>
        <section className="surface-card">
          <h2>Workspace toolbar</h2>
          <div className="form-grid">
            <label><input type="checkbox" checked={settings.toolbar.note}
              onChange={(event) => void store.setToolbarActionVisible('note', event.target.checked)} /> Show New note</label>
            <label><input type="checkbox" checked={settings.toolbar.search}
              onChange={(event) => void store.setToolbarActionVisible('search', event.target.checked)} /> Show Search</label>
          </div>
        </section>
        <section className="surface-card">
          <h2>Activity log</h2>
          <div className="form-grid">
            <NumberSetting label="Retention days" value={settings.audit.retentionDays} min={1} max={36_500}
              save={(retentionDays) => store.setAuditSettings({ ...useSettingsStore.getState().settings.audit, retentionDays })} />
            <NumberSetting label="Maximum entries" value={settings.audit.maxEntries} min={100} max={1_000_000}
              save={(maxEntries) => store.setAuditSettings({ ...useSettingsStore.getState().settings.audit, maxEntries })} />
          </div>
        </section>
        <div className="actions">
          <button type="button" className="btn" onClick={() => open('release-notes')}>Release Notes</button>
          {updatesConfigured && <button type="button" className="btn" onClick={() => open('updates')}>Updates</button>}
          {store.saving && <span role="status">Saving…</span>}
        </div>
      </div>
    </main>
  );
}

function NumberSetting({ label, min, max, value, save }: {
  label: string; min: number; max: number; value: number; save(value: number): Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="form-field">{label}
      <input className="form-input" type="number" min={min} max={max} value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => {
          const number = event.target.valueAsNumber;
          if (Number.isInteger(number) && number >= min && number <= max && number !== value) void save(number);
          setDraft(null);
        }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
    </label>
  );
}
