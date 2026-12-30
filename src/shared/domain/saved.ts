export interface SavedFolder {
  id: string;
  name: string;
  connectionId: string | null;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SavedItem {
  id: string;
  name: string;
  folderId: string | null;
  connectionId: string | null;
  tags: string[];
  text: string;
  createdAt: number;
  updatedAt: number;
}

export interface SavedLibrarySnapshot {
  folders: SavedFolder[];
  items: SavedItem[];
}

export interface CreateSavedFolderInput {
  name: string;
  connectionId: string | null;
  parentId: string | null;
}

export interface UpdateSavedFolderInput extends CreateSavedFolderInput {
  id: string;
}

export interface CreateSavedItemInput {
  name: string;
  folderId: string | null;
  connectionId: string | null;
  tags: string[];
  text: string;
}

export interface UpdateSavedItemInput extends CreateSavedItemInput {
  id: string;
}

export interface DeleteSavedFolderResult {
  deletedFolderIds: string[];
  deletedItemIds: string[];
}
