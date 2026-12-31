import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  CreateSavedItemInput,
  SavedFolder,
  SavedItem,
  UpdateSavedItemInput,
} from '../../../shared/domain/index.js';
import { savedFolderPath } from '../../saved-item-utils.js';
import { useConnectionStore } from '../../stores/connections.js';
import { savedRootNodeId, useSavedLibraryStore } from '../../stores/saved.js';
import { theme } from '../../theme.js';
import { ActionDialog } from '../Common/ActionDialog.js';
import { Chevron, Icon } from '../Common/Icon.js';
import { ContextMenu, type ContextMenuItem } from '../Common/ContextMenu.js';
import { SaveItemDialog } from '../Saved/SaveItemDialog.js';
import type { TreeNode } from './tree-model.js';
import { formatNumber } from '../../format-number.js';

const SAVED_ITEM_MIME = 'application/x-cacheg-saved-item';
const SAVED_FOLDER_MIME = 'application/x-cacheg-saved-folder';

type FolderAction =
  | { kind: 'create'; connectionId: string | null; parentId: string | null; label: string }
  | { kind: 'rename'; folder: SavedFolder }
  | { kind: 'delete'; folder: SavedFolder };

type ItemAction = { kind: 'delete'; item: SavedItem };

export function useSavedTree(search: string) {
  const {
    folders,
    items,
    expandedNodeIds,
    toggleNode,
    setNodeExpanded,
    createFolder,
    updateFolder,
    deleteFolder,
    updateItem,
    deleteItem,
    openItem,
    error: storeError,
    clearError,
  } = useSavedLibraryStore(useShallow((state) => ({
    folders: state.folders,
    items: state.items,
    expandedNodeIds: state.expandedNodeIds,
    toggleNode: state.toggleNode,
    setNodeExpanded: state.setNodeExpanded,
    createFolder: state.createFolder,
    updateFolder: state.updateFolder,
    deleteFolder: state.deleteFolder,
    updateItem: state.updateItem,
    deleteItem: state.deleteItem,
    openItem: state.openItem,
    error: state.error,
    clearError: state.clearError,
  })));
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [folderAction, setFolderAction] = useState<FolderAction | null>(null);
  const [itemAction, setItemAction] = useState<ItemAction | null>(null);
  const [editingItem, setEditingItem] = useState<SavedItem | null>(null);
  const [movingFolder, setMovingFolder] = useState<SavedFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const showMenu = (event: React.MouseEvent, menuItems: ContextMenuItem[]) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY, items: menuItems });
  };

  const folderMenu = (event: React.MouseEvent, folder: SavedFolder) => showMenu(event, [
    { label: 'New Subfolder…', onSelect: () => setFolderAction({ kind: 'create', connectionId: folder.connectionId, parentId: folder.id, label: folder.name }) },
    { label: 'Rename…', onSelect: () => setFolderAction({ kind: 'rename', folder }) },
    { label: 'Move…', onSelect: () => setMovingFolder(folder) },
    { label: 'Delete…', separatorBefore: true, danger: true, onSelect: () => setFolderAction({ kind: 'delete', folder }) },
  ]);

  const itemMenu = (event: React.MouseEvent, item: SavedItem) => showMenu(event, [
    { label: 'Open', onSelect: () => { openItem(item.id); } },
    { label: 'Edit Details…', separatorBefore: true, onSelect: () => setEditingItem(item) },
    { label: 'Rename…', onSelect: () => setEditingItem(item) },
    { label: 'Move…', onSelect: () => setEditingItem(item) },
    { label: 'Delete…', separatorBefore: true, danger: true, onSelect: () => setItemAction({ kind: 'delete', item }) },
  ]);

  const performFolderAction = async (value: string) => {
    if (!folderAction || busy) return;
    setBusy(true);
    setLocalError(null);
    clearError();
    try {
      if (folderAction.kind === 'create') {
        const folder = await createFolder({ name: value.trim(), connectionId: folderAction.connectionId, parentId: folderAction.parentId });
        setNodeExpanded(folderAction.parentId ?? savedRootNodeId(folderAction.connectionId), true);
        setNodeExpanded(folder.id, true);
      } else if (folderAction.kind === 'rename') {
        await updateFolder({
          id: folderAction.folder.id,
          name: value.trim(),
          connectionId: folderAction.folder.connectionId,
          parentId: folderAction.folder.parentId,
        });
      } else {
        await deleteFolder(folderAction.folder.id);
      }
      setFolderAction(null);
    } catch (error) {
      setLocalError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const performItemDelete = async (value: string) => {
    if (!itemAction || value !== itemAction.item.name || busy) return;
    setBusy(true);
    setLocalError(null);
    try {
      await deleteItem(itemAction.item.id);
      setItemAction(null);
    } catch (error) {
      setLocalError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const moveDroppedNode = async (
    event: React.DragEvent,
    targetFolderId: string | null,
    targetConnectionId: string | null,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setDropTarget(null);
    const itemId = event.dataTransfer.getData(SAVED_ITEM_MIME);
    const folderId = event.dataTransfer.getData(SAVED_FOLDER_MIME);
    try {
      if (itemId) {
        const item = items.find((candidate) => candidate.id === itemId);
        if (item) await updateItem(toUpdateItem(item, { folderId: targetFolderId, connectionId: targetConnectionId }));
      } else if (folderId) {
        const folder = folders.find((candidate) => candidate.id === folderId);
        if (folder) await updateFolder({
          id: folder.id,
          name: folder.name,
          connectionId: targetConnectionId,
          parentId: targetFolderId,
        });
      }
      setNodeExpanded(targetFolderId ?? savedRootNodeId(targetConnectionId), true);
    } catch (error) {
      setLocalError(errorMessage(error));
    }
  };

  const dropProps = (targetId: string, targetFolderId: string | null, connectionId: string | null): React.HTMLAttributes<HTMLDivElement> => ({
    onDragOver: (event) => {
      if (!hasSavedDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setDropTarget(targetId);
    },
    onDragLeave: (event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
    },
    onDrop: (event) => void moveDroppedNode(event, targetFolderId, connectionId),
  });

  function rowsFor(connectionId: string | null, label: string): TreeNode {
    const rootKey = savedRootNodeId(connectionId);
    const scopedFolders = folders.filter((folder) => folder.connectionId === connectionId);
    const scopedItems = items.filter((item) => item.connectionId === connectionId);
    const rootExpanded = !!search || expandedNodeIds.has(rootKey);

    function visibleFolder(folder: SavedFolder) {
      if (!search || folder.name.toLocaleLowerCase().includes(search)) return true;
      const descendants = descendantFolderIds(folder.id, scopedFolders);
      return scopedFolders.some((candidate) => descendants.has(candidate.id) && candidate.name.toLocaleLowerCase().includes(search))
        || scopedItems.some((item) => item.folderId && (item.folderId === folder.id || descendants.has(item.folderId)) && itemMatches(item, search));
    }

    function children(parentId: string | null): TreeNode[] {
      const rows = [
        ...scopedFolders.filter((folder) => folder.parentId === parentId && visibleFolder(folder)).sort(byName).map(folderRow),
        ...scopedItems.filter((item) => item.folderId === parentId && (!search || itemMatches(item, search))).sort(byName).map(itemRow),
      ];
      return rows.length ? rows : [{ id: `saved-empty:${parentId ?? rootKey}`, label: 'No saved items', content: () => <EmptySaved /> }];
    }

    function drag(mime: string, id: string, name: string) {
      return {
        draggable: true,
        onDragStart: (event: React.DragEvent) => {
          event.stopPropagation();
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData(mime, id);
          event.dataTransfer.setData('text/plain', name);
        },
      };
    }

    function folderRow(folder: SavedFolder): TreeNode {
      const id = `saved-folder:${folder.id}`;
      const expanded = !!search || expandedNodeIds.has(folder.id);
      const toggle = () => { if (!search) toggleNode(folder.id); };
      return { id, label: `Saved folder ${folder.name}`, expanded, toggle, activate: toggle,
        children: expanded ? children(folder.id) : undefined,
        props: { ...drag(SAVED_FOLDER_MIME, folder.id, folder.name), ...dropProps(id, folder.id, connectionId),
          style: dropTarget === id ? dropStyle : undefined, onContextMenu: (event) => folderMenu(event, folder) },
        content: () => <><span style={chevronStyle}><Chevron open={expanded} /></span><Icon name="folder" /><span style={nameStyle}>{folder.name}</span></>,
      };
    }

    function itemRow(item: SavedItem): TreeNode {
      return { id: `saved-item:${item.id}`, label: `Saved note ${item.name}`, activate: () => { openItem(item.id); },
        props: { ...drag(SAVED_ITEM_MIME, item.id, item.name), onContextMenu: (event) => itemMenu(event, item) },
        content: () => <><span style={chevronStyle} /><Icon name="notes" /><span style={nameStyle}>{item.name}</span></>,
      };
    }

    const toggle = () => { if (!search) toggleNode(rootKey); };
    return {
      id: rootKey, label: `Saved for ${label}`, expanded: rootExpanded, toggle, activate: toggle,
      children: rootExpanded ? children(null) : undefined,
      props: { ...dropProps(rootKey, null, connectionId), style: dropTarget === rootKey ? dropStyle : undefined,
        onContextMenu: (event) => showMenu(event, [{ label: 'New Folder…',
          onSelect: () => setFolderAction({ kind: 'create', connectionId, parentId: null, label: 'Saved' }) }]) },
      content: () => <><span style={chevronStyle}><Chevron open={rootExpanded} /></span><SavedRootIcon />
        <span style={nameStyle}>Saved</span><small>{formatNumber(scopedItems.length)}</small></>,
    };
  }

  const descendantCounts = folderAction?.kind === 'delete' ? folderDeleteCounts(folderAction.folder.id, folders, items) : null;
  const combinedError = localError ?? storeError;

  const dialogs = (
    <>
      {combinedError && <div role="alert" style={{ padding: '3px 8px', color: theme.colors.danger, fontSize: 11 }}>{combinedError}</div>}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {folderAction && (
        <ActionDialog
          title={folderAction.kind === 'create' ? 'New saved folder' : folderAction.kind === 'rename' ? 'Rename saved folder' : 'Delete saved folder'}
          description={folderAction.kind === 'create'
            ? `Create a folder inside ${folderAction.label}.`
            : folderAction.kind === 'rename'
              ? `Rename ${folderAction.folder.name}. Its contents will stay in place.`
              : `Delete ${folderAction.folder.name} and all ${formatNumber(descendantCounts?.folders ?? 0)} folder(s) and ${formatNumber(descendantCounts?.items ?? 0)} saved item(s) inside it.`}
          inputLabel={folderAction.kind === 'delete' ? `Type "${folderAction.folder.name}" to confirm` : 'Folder name'}
          initialValue={folderAction.kind === 'rename' ? folderAction.folder.name : ''}
          requiredValue={folderAction.kind === 'delete' ? folderAction.folder.name : undefined}
          confirmLabel={folderAction.kind === 'delete' ? 'Delete folder tree' : folderAction.kind === 'rename' ? 'Rename' : 'Create'}
          danger={folderAction.kind === 'delete'}
          busy={busy}
          error={localError}
          onCancel={() => { if (!busy) { setFolderAction(null); setLocalError(null); } }}
          onConfirm={(value) => void performFolderAction(value)}
        />
      )}
      {itemAction && (
        <ActionDialog
          title="Delete saved item"
          description={`Delete ${itemAction.item.name}. Any open tab will remain available as an unsaved tab.`}
          inputLabel={`Type "${itemAction.item.name}" to confirm`}
          initialValue=""
          requiredValue={itemAction.item.name}
          confirmLabel="Delete saved item"
          danger
          busy={busy}
          error={localError}
          onCancel={() => { if (!busy) setItemAction(null); }}
          onConfirm={(value) => void performItemDelete(value)}
        />
      )}
      {editingItem && (
        <SaveItemDialog
          input={toCreateItem(editingItem)}
          existingId={editingItem.id}
          title="Edit Saved Item"
          onClose={() => setEditingItem(null)}
          onSaved={() => setEditingItem(null)}
        />
      )}
      {movingFolder && (
        <MoveFolderDialog folder={movingFolder} onClose={() => setMovingFolder(null)} />
      )}
    </>
  );
  return { rowsFor, dialogs };
}

function MoveFolderDialog({ folder, onClose }: { folder: SavedFolder; onClose: () => void }) {
  const profiles = useConnectionStore((state) => state.profiles);
  const { folders, updateFolder } = useSavedLibraryStore(useShallow((state) => ({
    folders: state.folders,
    updateFolder: state.updateFolder,
  })));
  const [connectionId, setConnectionId] = useState<string | null>(folder.connectionId);
  const [parentId, setParentId] = useState<string | null>(folder.parentId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const excluded = descendantFolderIds(folder.id, folders);
  excluded.add(folder.id);
  const targets = folders.filter((candidate) => candidate.connectionId === connectionId && !excluded.has(candidate.id)).sort(byName);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await updateFolder({ id: folder.id, name: folder.name, connectionId, parentId });
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="presentation" style={overlayStyle}>
      <div role="dialog" aria-modal="true" aria-label="Move saved folder" style={dialogStyle}>
        <strong style={{ fontSize: 14 }}>Move {folder.name}</strong>
        <label style={labelStyle}>Connection
          <select style={inputStyle} value={connectionId ?? ''} onChange={(event) => { setConnectionId(event.target.value || null); setParentId(null); }}>
            <option value="">Unassigned</option>
            {profiles.map((profile) => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
          </select>
        </label>
        <label style={labelStyle}>Destination
          <select style={inputStyle} value={parentId ?? ''} onChange={(event) => setParentId(event.target.value || null)}>
            <option value="">Saved root</option>
            {targets.map((target) => <option key={target.id} value={target.id}>{savedFolderPath(target.id, folders)}</option>)}
          </select>
        </label>
        {error && <div role="alert" style={{ color: theme.colors.danger, fontSize: 12 }}>{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 7, marginTop: 14 }}>
          <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>{busy ? 'Moving…' : 'Move'}</button>
        </div>
      </div>
    </div>
  );
}

function SavedRootIcon() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3h10v10H3z" /><path d="M5.5 6h5M5.5 8.5h5M5.5 11h3" /></svg>;
}

function EmptySaved() {
  return <div style={{ padding: '3px 8px 3px 24px', color: theme.colors.textFaint, fontSize: 11 }}>Nothing saved yet</div>;
}

function toCreateItem(item: SavedItem): CreateSavedItemInput {
  return {
    name: item.name,
    folderId: item.folderId,
    connectionId: item.connectionId,
    tags: [...item.tags],
    text: item.text,
  };
}

function toUpdateItem(item: SavedItem, partial: Pick<SavedItem, 'folderId' | 'connectionId'>): UpdateSavedItemInput {
  return { ...toCreateItem(item), id: item.id, ...partial };
}

function descendantFolderIds(id: string, folders: SavedFolder[]): Set<string> {
  const result = new Set<string>();
  const queue = [id];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const folder of folders) {
      if (folder.parentId === parent && !result.has(folder.id)) {
        result.add(folder.id);
        queue.push(folder.id);
      }
    }
  }
  return result;
}

function folderDeleteCounts(id: string, folders: SavedFolder[], items: SavedItem[]) {
  const descendants = descendantFolderIds(id, folders);
  descendants.add(id);
  return {
    folders: descendants.size,
    items: items.filter((item) => !!item.folderId && descendants.has(item.folderId)).length,
  };
}

function itemMatches(item: SavedItem, search: string): boolean {
  return [item.name, ...item.tags]
    .join(' ').toLocaleLowerCase().includes(search);
}

function byName<T extends { name: string }>(left: T, right: T): number {
  return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
}

function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}

function hasSavedDrag(event: React.DragEvent): boolean {
  return event.dataTransfer.types.includes(SAVED_ITEM_MIME) || event.dataTransfer.types.includes(SAVED_FOLDER_MIME);
}

const dropStyle = { outline: '1px solid var(--color-focus)', outlineOffset: -1 };
const chevronStyle: React.CSSProperties = { display: 'grid', placeItems: 'center', width: 14, flexShrink: 0 };
const nameStyle: React.CSSProperties = { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const overlayStyle: React.CSSProperties = { position: 'fixed', inset: 0, zIndex: 20_000, display: 'grid', placeItems: 'center', background: 'var(--color-backdrop)', padding: 24 };
const dialogStyle: React.CSSProperties = { width: 'min(440px, calc(100vw - 40px))', background: theme.colors.panel, border: `1px solid ${theme.colors.borderStrong}`, borderRadius: 5, boxShadow: 'var(--shadow-overlay)', padding: 16 };
const labelStyle: React.CSSProperties = { display: 'block', marginTop: 12, color: theme.colors.textMuted, fontSize: 12 };
const inputStyle: React.CSSProperties = { display: 'block', boxSizing: 'border-box', width: '100%', marginTop: 4, padding: '6px 8px', background: theme.colors.input, color: theme.colors.text, border: `1px solid ${theme.colors.borderStrong}`, borderRadius: 3 };
