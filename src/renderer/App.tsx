import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { WorkspaceTab } from '../shared/domain/index.js';
import { containsKnownSecretMaterial } from '../shared/redaction/index.js';
import { errorMessage } from '../shared/errors/index.js';
import type { MenuAction } from '../shared/ipc/index.js';
import { ActivityLogView } from './components/Activity/ActivityLogView.js';
import { CommandPalette } from './components/CommandPalette/CommandPalette.js';
import { ContextMenu } from './components/Common/ContextMenu.js';
import { ConnectionsView } from './components/Connections/ConnectionsView.js';
import { ReleaseNotesView } from './components/ReleaseNotes/ReleaseNotesView.js';
import { SettingsView } from './components/Settings/SettingsView.js';
import { Explorer } from './components/Sidebar/Explorer.js';
import { EditorGrid } from './components/TabBar/EditorGrid.js';
import { UpdatesView } from './components/Updates/UpdatesView.js';
import { WelcomeView } from './components/Welcome/WelcomeView.js';
import { confirmAction } from './confirm-action.js';
import { installSelectAll } from './select-all.js';
import { useCommandPaletteStore } from './stores/command-palette.js';
import { canDiscardProfileDraft, useConnectionStore } from './stores/connections.js';
import { useSavedLibraryStore } from './stores/saved.js';
import { useSettingsStore } from './stores/settings.js';
import { useToastStore } from './stores/toasts.js';
import { useUpdatesStore } from './stores/updates.js';
import { useWorkspaceStore } from './stores/workspace.js';
import { requestCloseTabs } from './workspace-actions.js';
import { persistedWorkspaceFingerprint, workspaceSnapshot } from './workspace-persistence.js';

const NoteView = lazy(() => import('./components/Saved/NoteView.js').then(({ NoteView }) => ({ default: NoteView })));

export default function App() {
  const { tabs, groups, activeTabId } = useWorkspaceStore();
  const palette = useCommandPaletteStore((state) => state.isOpen);
  const [profileTarget, setProfileTarget] = useState<{ id: string | null; creating: boolean; revision: number }>({ id: null, creating: false, revision: 0 });
  const [updatesConfigured, setUpdatesConfigured] = useState(false);
  const [startupError, setStartupError] = useState('');
  const [saveError, setSaveError] = useState('');
  const notices = useToastStore((state) => state.notifications);
  const [ready, setReady] = useState(false);
  const pending = useRef<Promise<void>>(Promise.resolve());
  const confirmed = useRef('');
  const persist = useCallback(() => {
    const save = async () => {
      const state = useWorkspaceStore.getState();
      const fingerprint = persistedWorkspaceFingerprint(state);
      if (fingerprint === confirmed.current) return;
      await window.cacheg.workspace.save(workspaceSnapshot(state));
      confirmed.current = fingerprint;
    };
    const next = pending.current.catch(() => undefined).then(save);
    pending.current = next;
    return next;
  }, []);

  useEffect(() => {
    let mounted = true;
    const api = window.cacheg;
    const unlisten = api.events.onUpdateStatus(useUpdatesStore.getState().applyPayload);
    let prompted = false;
    const bootstrap = async () => {
      try {
        const [snapshot, info] = await Promise.all([
          api.workspace.load(), api.system.info(),
          useSettingsStore.getState().load(), useConnectionStore.getState().load(),
        ]);
        if (!mounted) return;
        useWorkspaceStore.getState().restore(snapshot, info.updatesConfigured);
        await useSavedLibraryStore.getState().load();
        if (!mounted) return;
        confirmed.current = persistedWorkspaceFingerprint(useWorkspaceStore.getState());
        setUpdatesConfigured(info.updatesConfigured);
        if (info.updatesConfigured) {
          void useUpdatesStore.getState().check().then(async () => {
            const update = useUpdatesStore.getState();
            if (update.phase !== 'available' || prompted || !mounted) return;
            prompted = true;
            if (update.delivery === 'website' && update.downloadUrl) {
              if (await confirmAction(`CacheG v${update.availableVersion} is available. Open the installer link?`)) {
                window.open(update.downloadUrl, '_blank', 'noopener,noreferrer');
              }
            } else if (update.delivery === 'in-app'
              && await confirmAction(`CacheG v${update.availableVersion} is available. Download it now?`)) {
              await update.install();
            }
          }).catch(() => undefined);
        }
      } catch (error) {
        if (mounted) setStartupError(errorMessage(error));
      } finally {
        if (mounted) setReady(true);
        void api.window.show().catch(() => undefined);
      }
    };
    void bootstrap();
    return () => { mounted = false; unlisten(); };
  }, []);

  useEffect(() => {
    if (!ready || startupError) return;
    let timer: number | undefined;
    const remove = useWorkspaceStore.subscribe(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void persist().then(() => setSaveError(''), (error: unknown) => setSaveError(errorMessage(error)));
      }, 450);
    });
    const close = window.cacheg.events.onClosing(() => {
      window.clearTimeout(timer);
      void Promise.allSettled([persist(), useSettingsStore.getState().flush()])
        .then(() => window.cacheg.window.close());
    });
    return () => { window.clearTimeout(timer); remove(); close(); };
  }, [persist, ready, startupError]);

  useEffect(() => installSelectAll(), []);

  const openProfile = useCallback((id: string | null, creating = false) => {
    void canDiscardProfileDraft().then((allowed) => {
      if (!allowed) return;
      setProfileTarget((previous) => ({ id, creating, revision: previous.revision + 1 }));
      useWorkspaceStore.getState().openView('connections');
    });
  }, []);
  const perform = useCallback((action: MenuAction) => {
    const state = useWorkspaceStore.getState();
    if (action === 'note') state.openNote();
    else if (action === 'palette') useCommandPaletteStore.getState().toggle();
    else if (action === 'close-tab') {
      if (state.activeTabId) void requestCloseTabs([state.activeTabId]);
    } else if (action === 'split') {
      const group = state.groups.findIndex((candidate) => candidate.active === state.activeTabId);
      if (group >= 0 && state.activeTabId) state.moveTab(state.activeTabId, { group, edge: 'right' });
    } else if (action === 'save' || action === 'save-as') {
      window.dispatchEvent(new CustomEvent('cacheg-save-note', { detail: action === 'save-as' }));
    } else if (['welcome', 'connections', 'activity', 'settings', 'release-notes'].includes(action)) {
      state.openView(action);
    }
  }, []);

  useEffect(() => {
    if (!ready) return;
    const unlisten = window.cacheg.events.onMenu(perform);
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      if (dialog && key !== 'k') return;
      const action: MenuAction | undefined = key === 'k' || (key === 'p' && event.shiftKey) ? 'palette'
        : key === 'n' && !event.shiftKey ? 'note'
        : key === 'w' && !event.shiftKey ? 'close-tab'
        : key === ',' ? 'settings'
        : key === '\\' ? 'split'
        : key === 's' ? (event.shiftKey ? 'save-as' : 'save')
        : undefined;
      if (!action) return;
      event.preventDefault();
      perform(action);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => { window.removeEventListener('keydown', onKeyDown, true); unlisten(); };
  }, [perform, ready]);

  const [visitedTabs, setVisitedTabs] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setVisitedTabs((previous) => {
      const next = tabs.filter((tab) => previous.has(tab.id) || groups.some((group) => group.active === tab.id));
      return next.length === previous.size && next.every((tab) => previous.has(tab.id))
        ? previous : new Set(next.map((tab) => tab.id));
    });
  }, [tabs, groups]);

  const render = (tab: WorkspaceTab) => {
    switch (tab.kind) {
      case 'welcome': return <WelcomeView onProfile={openProfile} />;
      case 'note': return <Suspense fallback={<p role="status">Loading editor…</p>}><NoteView tab={tab} /></Suspense>;
      case 'connections': return <ConnectionsView target={profileTarget} onRequest={openProfile}
        onSelect={(id) => setProfileTarget((previous) => ({ id, creating: false, revision: previous.revision + 1 }))} />;
      case 'settings': return <SettingsView updatesConfigured={updatesConfigured} />;
      case 'activity': return <ActivityLogView />;
      case 'release-notes': return <ReleaseNotesView />;
      case 'updates': return updatesConfigured ? <UpdatesView /> : null;
    }
  };

  if (!ready) return <div className="app-frame" aria-busy="true" />;
  return (
    <div className="app-frame">
      <AppMenu perform={perform} />
      {startupError && <div className="error-banner" role="alert">{startupError}</div>}
      {tabs.some((tab) => containsKnownSecretMaterial(tab.editorContent)) && (
        <div className="error-banner" role="status">Notes containing detected credentials are excluded from workspace autosave.</div>
      )}
      {saveError && <div className="error-banner" role="alert">Workspace save failed. {saveError}</div>}
      <div className="app-main">
        <Explorer onProfile={openProfile} selectedProfile={profileTarget.id} updatesConfigured={updatesConfigured} />
        <EditorGrid>
          {tabs.length ? tabs.filter((tab) => groups.some((group) => group.active === tab.id) || visitedTabs.has(tab.id)).map((tab) => {
            const owner = groups.findIndex((group) => group.ids.includes(tab.id));
            const active = groups[owner]?.active === tab.id;
            return (
              <section key={tab.id} data-group-surface={active ? owner : undefined} aria-label={tab.title}
                onFocusCapture={() => { if (activeTabId !== tab.id) useWorkspaceStore.getState().setActiveTab(tab.id); }}
                hidden={!active} data-testid="workspace-tab-content"
                style={{ display: active ? 'flex' : 'none', flexDirection: 'column', minWidth: 0, minHeight: 0,
                  gridColumn: 2 * owner + 1, gridRow: 2, overflow: 'hidden' }}
                onPointerDownCapture={() => { if (activeTabId !== tab.id) useWorkspaceStore.getState().setActiveTab(tab.id); }}>
                {render(tab)}
              </section>
            );
          }) : <WelcomeView onProfile={openProfile} />}
        </EditorGrid>
      </div>
      <div className="toast-stack" aria-live="polite">
        {notices.map((notice) => (
          <button key={notice.id} className={`btn ${notice.tone === 'error' ? 'btn-danger' : ''}`} type="button"
            onClick={() => useToastStore.getState().dismiss(notice.id)}>{notice.message}</button>
        ))}
      </div>
      {palette && <CommandPalette onProfile={openProfile} updatesConfigured={updatesConfigured} />}
    </div>
  );
}

const menus: Record<string, Array<[label: string, action: MenuAction, shortcut?: string]>> = {
  File: [['New Note', 'note', 'Cmd/Ctrl+N'], ['Save Note', 'save', 'Cmd/Ctrl+S'],
    ['Save Note As…', 'save-as', 'Cmd/Ctrl+Shift+S'], ['Close Tab', 'close-tab', 'Cmd/Ctrl+W']],
  View: [['Welcome', 'welcome'], ['Connections', 'connections'], ['Activity Log', 'activity'],
    ['Settings', 'settings'], ['Split Right', 'split'], ['Command Palette', 'palette', 'Cmd/Ctrl+K']],
  Help: [['Release Notes', 'release-notes']],
};

function AppMenu({ perform }: { perform(action: MenuAction): void }) {
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const active = useWorkspaceStore((state) => state.tabs.find((tab) => tab.id === state.activeTabId));
  const canSplit = useWorkspaceStore((state) => state.groups.some((group) => group.active === state.activeTabId && group.ids.length > 1));
  return (
    <nav className="app-menu" aria-label="Application menu">
      {Object.keys(menus).map((name) => (
        <button key={name} type="button" className="btn btn-quiet" aria-haspopup="menu"
          aria-expanded={menu?.name === name} onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenu({ name, x: rect.left, y: rect.bottom });
          }}>{name}</button>
      ))}
      {menu && <ContextMenu label={menu.name} x={menu.x} y={menu.y} onClose={() => setMenu(null)}
        items={menus[menu.name]!.map(([label, action, shortcut]) => ({
          label, shortcut, onSelect: () => perform(action),
          disabled: (action === 'split' && !canSplit) || (action === 'close-tab' && !active)
            || ((action === 'save' || action === 'save-as') && active?.kind !== 'note'),
        }))} />}
    </nav>
  );
}
