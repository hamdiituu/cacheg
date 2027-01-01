import { requestCloseTabs } from '../../workspace-actions.js';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  bulkClosableTabIds,
  isTabRenameable,
  useWorkspaceStore,
} from '../../stores/workspace.js';
import type { WorkspaceTab } from '../../../shared/domain/index.js';
import { ContextMenu, type ContextMenuItem } from '../Common/ContextMenu.js';
import { useCommandPaletteStore } from '../../stores/command-palette.js';
import { Icon, type IconName } from '../Common/Icon.js';
import { SEARCH_SHORTCUT } from '../../keyboard-shortcut.js';
import { useConnectionStore } from '../../stores/connections.js';
import { useSettingsStore } from '../../stores/settings.js';
import { beginTabDrag } from './tab-drag.js';

const s: Record<string, React.CSSProperties> = {
  bar: {
    display: 'flex', background: 'var(--color-panel)', boxShadow: 'inset 0 -1px var(--color-border)',
    height: 36, overflow: 'hidden', flexShrink: 0,
  },
  actions: {
    display: 'flex', alignItems: 'center', gap: 2, padding: '0 6px', flexShrink: 0, alignSelf: 'stretch',
    borderLeft: '1px solid var(--color-border)',
  },
  tabViewport: {
    position: 'relative', flex: 1, minWidth: 0, alignSelf: 'stretch', overflow: 'hidden',
  },
  tabs: {
    display: 'flex', width: '100%', height: '100%', minWidth: 0, overflowX: 'auto', overflowY: 'hidden',
  },
  tab: {
    position: 'relative', display: 'flex', alignItems: 'center', gap: 4, padding: '0 6px 0 10px',
    fontSize: 12, borderRight: '1px solid var(--color-border)', cursor: 'pointer',
    whiteSpace: 'nowrap', minWidth: 0, flexShrink: 0,
  },
  tabColor: { position: 'absolute', inset: '0 0 auto', height: 2 },
  tabIdentity: {
    height: '100%', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6,
  },
  tabSelect: {
    height: '100%', minWidth: 0, display: 'flex', alignItems: 'center', gap: 6,
    padding: 0, border: 0, background: 'transparent',
    color: 'inherit', font: 'inherit', whiteSpace: 'nowrap', cursor: 'pointer',
  },
  tabTitle: {
    maxWidth: 200, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis',
  },
  dirtyDot: { width: 6, height: 6, borderRadius: '50%', background: 'var(--color-warning)', flexShrink: 0 },
  pinnedDivider: { width: 1, alignSelf: 'stretch', flexShrink: 0, background: 'var(--color-border-strong)' },
  renameInput: {
    width: 130, minWidth: 72, border: '1px solid var(--color-focus)', borderRadius: 2,
    outline: 0, background: 'var(--color-input)', color: 'var(--color-text)',
    padding: '2px 5px', font: 'inherit', lineHeight: '16px',
  },
};

const kindIcon: Record<WorkspaceTab['kind'], IconName> = {
  welcome: 'home',
  note: 'notes',
  connections: 'connection',
  settings: 'settings',
  activity: 'history',
  'release-notes': 'notes',
  updates: 'update',
  keys: 'key',
  console: 'connection',
  'server-summary': 'database',
};

interface ScrollMetrics {
  clientWidth: number;
  scrollWidth: number;
  scrollLeft: number;
}

interface ScrollDrag {
  pointerId: number;
  startClientX: number;
  startScrollLeft: number;
  scrollPerPixel: number;
}

export function TabBar({ group = 0, actions = true }: { group?: number; actions?: boolean }) {
  const { tabs, activeTabId, focused, setTabPinned, renameTab, moveTab } = useWorkspaceStore(useShallow(state => ({
    tabs: state.tabs,
    activeTabId: state.groups[group]?.active,
    focused: state.groups[group]?.active === state.activeTabId,
    setTabPinned: state.setTabPinned,
    renameTab: state.renameTab,
    moveTab: state.moveTab,
  })));
  const ids = useWorkspaceStore(state => state.groups[group]?.ids);
  const groupIds = new Set(ids);
  const groupTabs = tabs.filter(t => groupIds.has(t.id));
  const [menu, setMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [scrollMetrics, setScrollMetrics] = useState<ScrollMetrics>({
    clientWidth: 0,
    scrollWidth: 0,
    scrollLeft: 0,
  });
  const viewportRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const scrollDragRef = useRef<ScrollDrag | null>(null);
  const pinnedCount = groupTabs.filter((tab) => tab.pinned).length;
  const tabOrder = groupTabs.map((tab) => `${tab.id}:${tab.pinned ? 'p' : 'u'}`).join('|');


  const updateScrollMetrics = useCallback(() => {
    const tabStrip = tabsRef.current;
    if (!tabStrip) return;
    const next = {
      clientWidth: tabStrip.clientWidth,
      scrollWidth: tabStrip.scrollWidth,
      scrollLeft: tabStrip.scrollLeft,
    };
    setScrollMetrics((current) => (
      current.clientWidth === next.clientWidth
      && current.scrollWidth === next.scrollWidth
      && current.scrollLeft === next.scrollLeft
        ? current
        : next
    ));
  }, []);

  useLayoutEffect(() => {
    if (!activeTabId || !tabsRef.current) return;
    const activeTab = Array.from(tabsRef.current.children).find((element) => (
      element instanceof HTMLElement && element.dataset.tabId === activeTabId
    ));
    activeTab?.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
    updateScrollMetrics();
  }, [activeTabId, tabOrder, updateScrollMetrics]);

  useLayoutEffect(() => {
    updateScrollMetrics();
  }, [tabOrder, updateScrollMetrics]);

  useEffect(() => {
    const tabStrip = tabsRef.current;
    const viewport = viewportRef.current;
    if (!tabStrip || !viewport) return;
    const handleWheel = (event: WheelEvent) => {
      if (tabStrip.scrollWidth <= tabStrip.clientWidth) return;
      const rawDelta = Math.abs(event.deltaX) > Math.abs(event.deltaY)
        ? event.deltaX
        : event.deltaY;
      if (rawDelta === 0) return;
      const deltaMultiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? tabStrip.clientWidth
          : 1;
      const previousScrollLeft = tabStrip.scrollLeft;
      tabStrip.scrollLeft += rawDelta * deltaMultiplier;
      if (tabStrip.scrollLeft !== previousScrollLeft) event.preventDefault();
    };
    const observer = new ResizeObserver(updateScrollMetrics);
    observer.observe(tabStrip);
    for (const child of tabStrip.children) observer.observe(child);
    tabStrip.addEventListener('scroll', updateScrollMetrics, { passive: true });
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    updateScrollMetrics();
    return () => {
      observer.disconnect();
      tabStrip.removeEventListener('scroll', updateScrollMetrics);
      viewport.removeEventListener('wheel', handleWheel);
    };
  }, [tabOrder, updateScrollMetrics]);

  const maxScrollLeft = Math.max(0, scrollMetrics.scrollWidth - scrollMetrics.clientWidth);
  const scrollbarTrackWidth = Math.max(0, scrollMetrics.clientWidth - 4);
  const scrollbarThumbWidth = scrollbarTrackWidth > 0 && scrollMetrics.scrollWidth > 0
    ? Math.min(
      scrollbarTrackWidth,
      Math.max(24, scrollbarTrackWidth * (scrollMetrics.clientWidth / scrollMetrics.scrollWidth)),
    )
    : 0;
  const scrollbarTravel = Math.max(0, scrollbarTrackWidth - scrollbarThumbWidth);
  const scrollbarThumbLeft = maxScrollLeft > 0
    ? (scrollMetrics.scrollLeft / maxScrollLeft) * scrollbarTravel
    : 0;

  const setScrollLeft = (value: number) => {
    const tabStrip = tabsRef.current;
    if (!tabStrip) return;
    tabStrip.scrollLeft = Math.max(0, Math.min(maxScrollLeft, value));
  };

  const startRename = useCallback((tab: WorkspaceTab) => {
    if (!isTabRenameable(tab)) return;
    setRenamingTabId(tab.id);
    setRenameDraft(tab.title);
  }, []);

  const commitRename = useCallback(() => {
    if (renamingTabId) renameTab(renamingTabId, renameDraft);
    setRenamingTabId(null);
    setRenameDraft('');
  }, [renameTab, renamingTabId, renameDraft]);

  const cancelRename = useCallback(() => {
    setRenamingTabId(null);
    setRenameDraft('');
  }, []);

  const showMenu = useCallback((tabId: string, event: React.MouseEvent) => {
    event.preventDefault();
    setMenu({ tabId, x: event.clientX, y: event.clientY });
  }, []);

  const menuItems = (tabId: string): ContextMenuItem[] => {
    const tab = groupTabs.find((candidate) => candidate.id === tabId);
    if (!tab) return [];
    const left = bulkClosableTabIds(groupTabs, tabId, 'left');
    const right = bulkClosableTabIds(groupTabs, tabId, 'right');
    const others = bulkClosableTabIds(groupTabs, tabId, 'others');
    const allUnpinned = bulkClosableTabIds(groupTabs, tabId, 'all');
    return [
      ...(isTabRenameable(tab) ? [{
        label: 'Rename Tab…',
        onSelect: () => startRename(tab),
      } satisfies ContextMenuItem] : []),
      {
        label: tab.pinned ? 'Unpin Tab' : 'Pin Tab',
        onSelect: () => setTabPinned(tab.id, !tab.pinned),
      },
      { label: 'Split Right', disabled: groupTabs.length < 2, onSelect: () => moveTab(tabId, { group, edge: 'right' }) },
      { label: 'Close', separatorBefore: true, onSelect: () => void requestCloseTabs([tabId]) },
      { label: 'Close Others', disabled: others.length === 0, onSelect: () => void requestCloseTabs(others) },
      { label: 'Close Tabs to the Left', disabled: left.length === 0, onSelect: () => void requestCloseTabs(left) },
      { label: 'Close Tabs to the Right', disabled: right.length === 0, onSelect: () => void requestCloseTabs(right) },
      { label: 'Close All Tabs', danger: true, separatorBefore: true, disabled: allUnpinned.length === 0, onSelect: () => void requestCloseTabs(allUnpinned) },
    ];
  };

  return (
    <div className="workspace-tab-bar" style={s.bar} data-testid="workspace-tab-bar">
      <div
        ref={viewportRef}
        className="workspace-tab-viewport"
        style={s.tabViewport}
        data-testid="workspace-tab-viewport"
      >
        <div
          ref={tabsRef}
          data-strip={group}
          id={"workspace-tab-list-" + group}
          className="workspace-tab-scroll"
          style={s.tabs}
          data-testid="workspace-tab-scroll"
        >
          {groupTabs.map((tab, index) => (
            <Fragment key={tab.id}>
              {pinnedCount > 0 && pinnedCount < groupTabs.length && index === pinnedCount && (
                <div style={s.pinnedDivider} data-testid="pinned-tab-divider" aria-hidden="true" />
              )}
              <Tab
                tab={tab}
                active={tab.id === activeTabId}
                focused={focused && tab.id === activeTabId}
                renaming={renamingTabId === tab.id}
                renameDraft={renamingTabId === tab.id ? renameDraft : ''}
                onRenameDraft={setRenameDraft}
                onStartRename={startRename}
                onCommitRename={commitRename}
                onCancelRename={cancelRename}
                onContextMenu={showMenu}
              />
            </Fragment>
          ))}
        </div>
        {maxScrollLeft > 0 && (
          <div
            className="workspace-tab-scrollbar"
            data-testid="workspace-tab-scrollbar"
            role="scrollbar"
            aria-label="Workspace tabs"
            aria-controls={"workspace-tab-list-" + group}
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={Math.round(maxScrollLeft)}
            aria-valuenow={Math.round(scrollMetrics.scrollLeft)}
            tabIndex={0}
            onKeyDown={(event) => {
              let next: number | null = null;
              if (event.key === 'ArrowLeft') next = scrollMetrics.scrollLeft - 40;
              else if (event.key === 'ArrowRight') next = scrollMetrics.scrollLeft + 40;
              else if (event.key === 'Home') next = 0;
              else if (event.key === 'End') next = maxScrollLeft;
              if (next === null) return;
              event.preventDefault();
              setScrollLeft(next);
            }}
            onPointerDown={(event) => {
              if (event.target !== event.currentTarget) return;
              const rect = event.currentTarget.getBoundingClientRect();
              const clickOffset = event.clientX - rect.left;
              const centeredThumb = clickOffset - scrollbarThumbWidth / 2;
              const ratio = scrollbarTravel > 0
                ? Math.max(0, Math.min(1, centeredThumb / scrollbarTravel))
                : 0;
              setScrollLeft(ratio * maxScrollLeft);
            }}
          >
            <div
              className="workspace-tab-scrollbar-thumb"
              data-testid="workspace-tab-scrollbar-thumb"
              style={{
                width: scrollbarThumbWidth,
                transform: `translateX(${scrollbarThumbLeft}px)`,
              }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                scrollDragRef.current = {
                  pointerId: event.pointerId,
                  startClientX: event.clientX,
                  startScrollLeft: scrollMetrics.scrollLeft,
                  scrollPerPixel: scrollbarTravel > 0 ? maxScrollLeft / scrollbarTravel : 0,
                };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const drag = scrollDragRef.current;
                if (!drag || drag.pointerId !== event.pointerId) return;
                setScrollLeft(
                  drag.startScrollLeft + (event.clientX - drag.startClientX) * drag.scrollPerPixel,
                );
              }}
              onPointerUp={(event) => {
                if (scrollDragRef.current?.pointerId !== event.pointerId) return;
                scrollDragRef.current = null;
                event.currentTarget.releasePointerCapture(event.pointerId);
              }}
              onPointerCancel={() => {
                scrollDragRef.current = null;
              }}
            />
          </div>
        )}
      </div>
      {actions && <WorkspaceActions />}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu.tabId)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

interface TabProps {
  tab: WorkspaceTab;
  active: boolean;
  focused: boolean;
  renaming: boolean;
  renameDraft: string;
  onRenameDraft: (value: string) => void;
  onStartRename: (tab: WorkspaceTab) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onContextMenu: (id: string, event: React.MouseEvent) => void;
}

const Tab = memo(function Tab({
  tab,
  active,
  focused,
  renaming,
  renameDraft,
  onRenameDraft,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onContextMenu,
}: TabProps) {
  const { setActiveTab, setTabPinned } = useWorkspaceStore(useShallow((state) => ({
    setTabPinned: state.setTabPinned,
    setActiveTab: state.setActiveTab,
  })));
  const connectionId = tab.connectionId;
  const profile = useConnectionStore(state => state.profiles.find(p => p.id === connectionId));
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!renaming) return;
    cancelledRef.current = false;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [renaming]);

  return (
    <div
      data-tab-id={tab.id}
      data-tab-kind={tab.kind}
      data-tab-pinned={tab.pinned ? 'true' : 'false'}
      data-tab-active={active ? 'true' : 'false'}
      data-tab-focused={active && focused ? 'true' : 'false'}
      className="workspace-tab"
      style={{ ...s.tab, touchAction: 'none', userSelect: 'none' }}
      onContextMenu={(event) => onContextMenu(tab.id, event)}
      onClick={event => {
        if (!renaming && !(event.target as Element).closest('button')) setActiveTab(tab.id);
      }}
      onAuxClick={event => { if (event.button === 1) void requestCloseTabs([tab.id]); }}
      onPointerDown={event => { if (!renaming) beginTabDrag(event, tab.id); }}
      title={`${tab.kind}: ${tab.title}${tab.dirty ? ' (modified)' : ''}${profile ? ' — ' + profile.name : ''}`}
    >
      {profile && <span data-tab-color aria-hidden="true" style={{
        ...s.tabColor, backgroundColor: profile.color ?? 'var(--color-accent)',
      }} />}
      {renaming ? (
        <div style={s.tabIdentity}>
          <Icon name={kindIcon[tab.kind]} size={13} />
          <input
            ref={inputRef}
            aria-label="Tab name"
            maxLength={120}
            value={renameDraft}
            style={s.renameInput}
            onChange={(event) => onRenameDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                onCommitRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelledRef.current = true;
                onCancelRename();
              }
            }}
            onBlur={() => {
              if (!cancelledRef.current) onCommitRename();
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          className="workspace-tab-select"
          data-tab-select
          aria-label={`Activate ${tab.title} tab${profile ? ' — ' + profile.name : ''}`}
          aria-current={active ? 'page' : undefined}
          style={s.tabSelect}
          onClick={() => setActiveTab(tab.id)}
          onDoubleClick={(event) => {
            if (!isTabRenameable(tab)) return;
            event.preventDefault();
            event.stopPropagation();
            onStartRename(tab);
          }}
        >
          <Icon name={kindIcon[tab.kind]} size={13} />
          <span style={s.tabTitle}>{tab.title}{tab.kind === 'keys' && profile ? ` · ${profile.name}` : ''}</span>
        </button>
      )}
      <button
        type="button"
        className="workspace-tab-close"
        {...(tab.pinned ? { 'data-tab-unpin': true } : { 'data-tab-close': true })}
        data-dirty={tab.dirty || undefined}
        aria-label={`${tab.pinned ? 'Unpin' : 'Close'} ${tab.title}`}
        title={`${tab.pinned ? 'Unpin' : 'Close'} ${tab.title}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          if (tab.pinned) setTabPinned(tab.id, false);
          else void requestCloseTabs([tab.id]);
        }}
      >
        {tab.pinned ? <PinIcon /> : <span className="workspace-tab-cross" aria-hidden="true">&#x2715;</span>}
        {tab.dirty && <span className="workspace-tab-dirty" style={s.dirtyDot} title="Modified" />}
      </button>
    </div>
  );
});

function PinIcon() {
  return (
    <svg
      aria-label="Pinned tab"
      role="img"
      data-testid="tab-pin-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{
        flexShrink: 0,
      }}
    >
      <title>Pinned tab</title>
      <path d="M5 2.5h6" />
      <path d="M6 2.5v3L4.5 8.75v1h7v-1L10 5.5v-3" />
      <path d="M8 9.75v3.75" />
    </svg>
  );
}

export function WorkspaceActions() {
  const openNote = useWorkspaceStore(state => state.openNote);
  const openPalette = useCommandPaletteStore(state => state.open);
  const { note, search } = useSettingsStore(state => state.settings.toolbar);
  if (!note && !search) return null;
  return (
    <div style={s.actions} data-testid="workspace-tab-actions">
      {note && <button type="button" onClick={openNote} className="btn btn-quiet" title="New note">
        <Icon name="notes" /> <span className="workspace-action-label">New note</span>
      </button>}
      {search && <button type="button" aria-label="Command Palette" onClick={openPalette} className="btn btn-quiet"
        title={`Command Palette (${SEARCH_SHORTCUT})`}>
        <Icon name="search" /> <span className="workspace-action-label">Search <kbd>{SEARCH_SHORTCUT}</kbd></span>
      </button>}
    </div>
  );
}
