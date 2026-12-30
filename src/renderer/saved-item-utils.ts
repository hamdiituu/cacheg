import type { CreateSavedItemInput, SavedItem, WorkspaceTab } from '../shared/domain/index.js';

export function savedInputForTab(tab: WorkspaceTab, existing?: SavedItem): CreateSavedItemInput {
  return {
    name: tab.title.trim() || 'Untitled',
    folderId: existing?.folderId ?? null,
    connectionId: tab.connectionId,
    tags: existing?.tags ?? [],
    text: tab.editorContent ?? '',
  };
}

export function savedFolderPath(
  folderId: string | null,
  folders: Array<{ id: string; name: string; parentId: string | null }>,
): string {
  if (!folderId) return 'Saved';
  const parts: string[] = [];
  const visited = new Set<string>();
  let current = folders.find((folder) => folder.id === folderId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    parts.unshift(current.name);
    current = current.parentId
      ? folders.find((folder) => folder.id === current!.parentId)
      : undefined;
  }
  return ['Saved', ...parts].join(' / ');
}
