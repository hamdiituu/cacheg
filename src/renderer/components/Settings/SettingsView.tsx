import { useId, useState } from 'react';
import { useSettingsStore } from '../../stores/settings.js';
import { useWorkspaceStore } from '../../stores/workspace.js';
import type { ThemePreference } from '../../theme.js';
import { confirmAction } from '../../confirm-action.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { LATEST_RELEASE } from '../../release-notes.js';
import { formatNumber } from '../../format-number.js';
import { ConfirmationSettings } from './ConfirmationSettings.js';

const previews: Record<ThemePreference, { app: string; panel: string; text: string; accent: string }> = {
  dark: { app: '#17191a', panel: '#25292a', text: '#e3e7e6', accent: '#b4a8ff' },
  light: { app: '#f7f8fa', panel: '#e6e9ef', text: '#202733', accent: '#5442b7' },
  system: { app: 'var(--color-app)', panel: 'var(--color-panel-raised)', text: 'var(--color-text)', accent: 'var(--color-accent-text)' },
};

const themeOptions = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'System' },
] as const;

export function SettingsView({ updatesConfigured }: { updatesConfigured: boolean }) {
  const store = useSettingsStore();
  const { settings } = store;
  const open = useWorkspaceStore((state) => state.openView);
  const [audit, setAudit] = useState('');
  const clearLogs = async () => {
    try {
      if (!await confirmAction('Permanently delete all activity log entries?')) return;
      const { deleted } = await window.cacheg.audit.clear({});
      setAudit(`${formatNumber(deleted)} activity log entries deleted.`);
    } catch (error) {
      setAudit(errorMessage(error));
    }
  };
  return (
    <main className="surface" data-testid="settings-view">
      <div className="settings-content">
        <h1>Settings</h1>
        <SettingsSection title="Appearance" description="Choose the color theme and visible workspace shortcuts.">
          <div className="settings-theme" role="radiogroup" aria-label="Application theme">
            {themeOptions.map(({ value, label }, index) => (
              <button key={value} type="button" className="settings-preview" role="radio" aria-label={`${label} theme`}
                aria-checked={value === settings.theme} tabIndex={value === settings.theme ? 0 : -1}
                onClick={() => void store.setTheme(value)}
                onKeyDown={(event) => {
                  const step = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1
                    : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
                  if (!step) return;
                  event.preventDefault();
                  const radios = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
                  const next = (index + step + themeOptions.length) % themeOptions.length;
                  radios?.[next]?.focus();
                  void store.setTheme(themeOptions[next]!.value);
                }}>
                <ThemePreview {...previews[value]} />
                <span>{label}</span>
              </button>
            ))}
          </div>
          <div className="settings-toolbar">
            <h3>Workspace toolbar</h3>
            <Preference label="Show New note" caption="Open a plain-text note from the tab bar." checked={settings.toolbar.note}
              onChange={(checked) => void store.setToolbarActionVisible('note', checked)} />
            <Preference label="Show Search" caption="Cmd/Ctrl+K still opens the command palette." checked={settings.toolbar.search}
              onChange={(checked) => void store.setToolbarActionVisible('search', checked)} />
          </div>
        </SettingsSection>

        <SettingsSection title="Note editor">
          <div className="form-grid">
            <NumberSetting label="Font size" value={settings.editor.fontSize} min={8} max={72} save={store.setEditorFontSize} />
            <NumberSetting label="Tab size" value={settings.editor.tabSize} min={1} max={16} save={(tabSize) => store.setEditor({ tabSize })} />
          </div>
          <Preference label="Mouse wheel font zoom" caption="Hold Cmd/Ctrl while scrolling in a note."
            checked={settings.editor.mouseWheelZoom} onChange={(checked) => void store.setEditorMouseWheelZoom(checked)} />
          <Preference label="Word wrap" checked={settings.editor.wordWrap}
            onChange={(wordWrap) => void store.setEditor({ wordWrap })} />
          <Preference label="Minimap" checked={settings.editor.minimap}
            onChange={(minimap) => void store.setEditor({ minimap })} />
        </SettingsSection>

        <SettingsSection title="Connections" description="Use 0 to keep idle connections open.">
          <NumberSetting label="Close idle connections after (seconds)" value={settings.connections.idleSeconds}
            min={0} max={86_400} save={store.setIdleSeconds} />
        </SettingsSection>

        <ConfirmationSettings />

        <SettingsSection title="Activity log" description="Choose how much local activity history to keep.">
          <div className="form-grid">
            <NumberSetting label="Retention days" value={settings.audit.retentionDays} min={1} max={36_500}
              save={(retentionDays) => store.setAuditSettings({ ...useSettingsStore.getState().settings.audit, retentionDays })} />
            <NumberSetting label="Maximum entries" value={settings.audit.maxEntries} min={100} max={1_000_000}
              save={(maxEntries) => store.setAuditSettings({ ...useSettingsStore.getState().settings.audit, maxEntries })} />
          </div>
          <div className="settings-about">
            <span>Inspect and filter recorded activity.</span>
            <div className="actions">
              <button type="button" className="btn btn-primary" onClick={() => open('activity')}>Open Activity Log</button>
              <button type="button" className="btn" onClick={() => void clearLogs()}>Clear All Logs…</button>
            </div>
          </div>
          {audit && <p role="status">{audit}</p>}
        </SettingsSection>

        <SettingsSection title="About &amp; updates">
          <div className="settings-about">
            <strong>CacheG {LATEST_RELEASE.version}</strong>
            <div className="actions">
              {updatesConfigured && <button type="button" className="btn" onClick={() => open('updates')}>Updates</button>}
              <button type="button" className="btn btn-primary" onClick={() => open('release-notes')}>Open Release Notes</button>
            </div>
          </div>
        </SettingsSection>
        <div className={store.error ? 'error-banner' : 'settings-status'} role={store.error ? 'alert' : 'status'}>
          {store.error ?? (store.saving ? 'Saving settings…' : '')}
        </div>
      </div>
    </main>
  );
}

function SettingsSection({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return <section className="settings-card">
    <header><h2>{title}</h2>{description && <p>{description}</p>}</header>
    <div className="settings-card-body">{children}</div>
  </section>;
}

function Preference({ label, caption, checked, onChange }: {
  label: string; caption?: string; checked: boolean; onChange(checked: boolean): void;
}) {
  const id = useId();
  return (
    <div className="settings-pref">
      <div><label htmlFor={id}>{label}</label>{caption && <p>{caption}</p>}</div>
      <input type="checkbox" className="settings-switch" id={id} checked={checked}
        onChange={(event) => onChange(event.target.checked)} />
    </div>
  );
}

function NumberSetting({ label, min, max, value, save }: {
  label: string; min: number; max: number; value: number; save(value: number): Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="form-input" type="number" min={min} max={max} value={draft ?? String(value)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => {
          const number = event.target.valueAsNumber;
          if (Number.isInteger(number) && number >= min && number <= max && number !== value) void save(number);
          setDraft(null);
        }}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
    </div>
  );
}
function ThemePreview({ app, panel, text, accent }: { app: string; panel: string; text: string; accent: string }) {
  return (
    <span aria-hidden="true" style={{ display: 'flex', height: 76, background: app, borderBottom: '1px solid #0002' }}>
      <span style={{ width: '27%', background: panel, borderRight: '1px solid #0002', padding: '12px 7px' }}>
        <span style={{ display: 'block', width: '72%', height: 4, borderRadius: 3, background: text, opacity: 0.45, marginBottom: 7 }} />
        <span style={{ display: 'block', width: '88%', height: 4, borderRadius: 3, background: accent, opacity: 0.85, marginBottom: 7 }} />
        <span style={{ display: 'block', width: '60%', height: 4, borderRadius: 3, background: text, opacity: 0.32 }} />
      </span>
      <span style={{ flex: 1, padding: '13px 11px' }}>
        <span style={{ display: 'block', width: '42%', height: 5, borderRadius: 3, background: accent, marginBottom: 10 }} />
        <span style={{ display: 'block', width: '90%', height: 4, borderRadius: 3, background: text, opacity: 0.52, marginBottom: 7 }} />
        <span style={{ display: 'block', width: '72%', height: 4, borderRadius: 3, background: text, opacity: 0.32 }} />
      </span>
    </span>
  );
}
