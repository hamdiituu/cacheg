import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { TabKind } from '../../../shared/domain/index.js';
import { useCommandPaletteStore } from '../../stores/command-palette.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useSavedLibraryStore } from '../../stores/saved.js';
import { TAB_TITLES, useWorkspaceStore } from '../../stores/workspace.js';

export function CommandPalette({ onProfile, updatesConfigured }: {
  onProfile(id: string | null): void;
  updatesConfigured: boolean;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const close = useCommandPaletteStore((state) => state.close);
  const profiles = useConnectionStore((state) => state.profiles);
  const { items, openItem } = useSavedLibraryStore();
  const { openView, openNote } = useWorkspaceStore();
  const views: Exclude<TabKind, 'note'>[] = ['welcome', 'connections', 'activity', 'settings', 'release-notes'];
  if (updatesConfigured) views.push('updates');
  const commands = [
    { key: 'new-note', label: 'New note', type: 'Command', run: openNote },
    ...views.map((kind) => ({ key: kind, label: TAB_TITLES[kind], type: 'View', run: () => openView(kind) })),
    ...profiles.map((profile) => ({ key: profile.id, label: profile.name, type: 'Profile', run: () => onProfile(profile.id) })),
    ...items.map((item) => ({ key: item.id, label: item.name, type: 'Note', run: () => openItem(item.id) })),
  ].filter((command) => `${command.label} ${command.type}`.toLowerCase().includes(query.trim().toLowerCase()));
  const current = commands[Math.min(selected, commands.length - 1)];
  const choose = (command: typeof current) => {
    if (!command) return;
    close();
    command.run();
  };
  return createPortal(
    <div style={{ position: 'fixed', inset: 0, zIndex: 15000, background: 'var(--color-backdrop)', display: 'grid', placeItems: 'start center', paddingTop: '12vh' }}
      onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div role="dialog" aria-label="Command Palette" aria-modal="true" className="surface-card"
        style={{ width: 'min(520px, 90vw)', boxShadow: 'var(--shadow-overlay)' }}>
        <input role="combobox" className="form-input" autoFocus aria-label="Search commands and saved items"
          aria-controls="cacheg-palette-options" aria-expanded="true" aria-activedescendant={current ? `cacheg-option-${current.key}` : undefined}
          placeholder="Search commands, profiles, and notes" value={query} style={{ width: '100%' }}
          onChange={(event) => { setQuery(event.target.value); setSelected(0); }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.stopPropagation(); close(); }
            if (event.key === 'Enter') { event.preventDefault(); choose(current); }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const next = Math.max(0, Math.min(commands.length - 1, selected + (event.key === 'ArrowDown' ? 1 : -1)));
              setSelected(next);
              document.getElementById(`cacheg-option-${commands[next]?.key}`)?.scrollIntoView({ block: 'nearest' });
            }
          }} />
        <div id="cacheg-palette-options" role="listbox" style={{ maxHeight: '50vh', overflow: 'auto', marginTop: 8 }}>
          {!commands.length && <p>No matches.</p>}
          {commands.map((command) => (
            <button id={`cacheg-option-${command.key}`} type="button" key={command.key} role="option"
              aria-selected={command === current} className="row-button"
              style={{ background: command === current ? 'var(--color-selected)' : undefined }} onClick={() => choose(command)}>
              <span style={{ flex: 1 }}>{command.label}</span><span>{command.type}</span>
            </button>
          ))}
        </div>
      </div>
    </div>, document.body,
  );
}
