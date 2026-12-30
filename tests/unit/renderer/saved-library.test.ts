import { expect, it } from 'vitest';
import { ipcSchemas } from '../../../src/shared/ipc/index.js';
import { savedFolderPath, savedInputForTab } from '../../../src/renderer/saved-item-utils.js';

it('builds a saved note with its metadata and plain text', () => {
  const input = savedInputForTab({ id: 'n', title: 'My note', kind: 'note', editorContent: 'memo', connectionId: 'p', dirty: true });
  expect(input).toEqual({ name: 'My note', folderId: null, connectionId: 'p', text: 'memo', tags: [] });
  const schema = ipcSchemas['cacheg:saved:item:create'];
  expect(schema.parse(input)).toEqual(input);
  expect(schema.safeParse({ ...input, name: ' ' }).success).toBe(false);
  expect(schema.safeParse({ ...input, text: 4 }).success).toBe(false);
  expect(schema.safeParse({ ...input, extra: 'unexpected' }).success).toBe(false);
});

it('formats a nested folder path and terminates if the hierarchy loops', () => {
  const folders = [{ id: 'a', name: 'Alpha', parentId: null }, { id: 'b', name: 'Beta', parentId: 'a' }];
  expect(savedFolderPath('b', folders)).toBe('Saved / Alpha / Beta');
  expect(savedFolderPath(null, folders)).toBe('Saved');
  expect(savedFolderPath('a', [{ id: 'a', name: 'Alpha', parentId: 'a' }])).toBe('Saved / Alpha');
});
