import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { TabKind } from '../../../shared/domain/index.js';
import { useCommandPaletteStore } from '../../stores/command-palette.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useSavedLibraryStore } from '../../stores/saved.js';
import { TAB_TITLES, useWorkspaceStore } from '../../stores/workspace.js';
import { Icon, type IconName } from '../Common/Icon.js';
import { profileAddress } from '../Connections/connection-draft.js';
import { savedFolderPath } from '../../saved-item-utils.js';
import { SEARCH_SHORTCUT } from '../../keyboard-shortcut.js';

export function CommandPalette({ onProfile, updatesConfigured }: {
  onProfile(id: string | null): void;
  updatesConfigured: boolean;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const close = useCommandPaletteStore((state) => state.close);
  const profiles = useConnectionStore((state) => state.profiles);
  const { items, folders, openItem } = useSavedLibraryStore();
  const { openView, openNote } = useWorkspaceStore();
  const views: Array<[Exclude<TabKind, 'note' | 'keys' | 'console' | 'server-summary'>, IconName]> = [
    ['welcome', 'home'], ['connections', 'connection'], ['activity', 'history'],
    ['settings', 'settings'], ['release-notes', 'notes'],
  ];
  if (updatesConfigured) views.push(['updates', 'update']);
  const commands: Array<{ key: string; label: string; detail: string; keywords?: string; icon: IconName; run(): void }> = [
    { key: 'new-note', label: 'New note', detail: 'Open a plain-text editor', icon: 'notes', run: openNote },
    ...views.map(([kind, icon]) => ({ key: kind, label: TAB_TITLES[kind], detail: 'Open view', icon, run: () => openView(kind) })),
    ...profiles.map((profile) => ({ key: profile.id, label: profile.name, detail: profileAddress(profile),
      icon: 'connection' as const, run: () => onProfile(profile.id) })),
    ...items.map((item) => ({ key: item.id, label: item.name, icon: 'notes' as const,
      detail: `${profiles.find((profile) => profile.id === item.connectionId)?.name ?? 'Unassigned'} · ${savedFolderPath(item.folderId, folders)}`,
      keywords: item.tags.join(' '), run: () => openItem(item.id) })),
  ];
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const visible = commands.filter((command) => terms.every((term) =>
    `${command.label} ${command.detail} ${command.keywords ?? ''}`.toLocaleLowerCase().includes(term))).slice(0, 30);
  const currentIndex = Math.min(selected, visible.length - 1);
  const current = visible[currentIndex];
  function choose(command: typeof current) {
    if (command) { close(); command.run(); }
  }
  return createPortal(
    <div className="palette-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div role="dialog" aria-label="Command Palette" aria-modal="true" className="palette-panel">
        <input role="combobox" autoFocus aria-label="Search commands and saved items"
          aria-controls="cacheg-palette-options" aria-expanded="true" aria-activedescendant={current ? `cacheg-option-${current.key}` : undefined}
          placeholder="Search commands, connections, or saved items…" value={query}
          onChange={(event) => { setQuery(event.target.value); setSelected(0); }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.stopPropagation(); close(); }
            if (event.key === 'Enter') { event.preventDefault(); choose(current); }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const next = Math.max(0, Math.min(visible.length - 1, currentIndex + (event.key === 'ArrowDown' ? 1 : -1)));
              setSelected(next);
              document.getElementById(`cacheg-option-${visible[next]?.key}`)?.scrollIntoView({ block: 'nearest' });
            }
          }} />
        <div id="cacheg-palette-options" role="listbox" className="palette-results">
          {!visible.length && <p>No matches.</p>}
          {visible.map((command, index) => (
            <button id={`cacheg-option-${command.key}`} type="button" key={command.key} role="option"
              aria-selected={command === current} className="row-button" onMouseMove={() => setSelected(index)} onClick={() => choose(command)}>
              <Icon name={command.icon} />
              <span><strong>{command.label}</strong><small>{command.detail}</small></span>
            </button>
          ))}
        </div>
        <footer>↑↓ navigate · Enter open · Esc close · {SEARCH_SHORTCUT} toggle</footer>
      </div>
    </div>, document.body,
  );
}
