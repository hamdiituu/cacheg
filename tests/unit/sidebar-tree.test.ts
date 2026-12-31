import { describe, expect, it } from 'vitest';
import { keyRows } from '../../src/renderer/components/Keys/key-names.js';
import { flattenTree, resolveFocus, treeDestination, type TreeNode } from '../../src/renderer/components/Sidebar/tree-model.js';
import { matchesLoadedName } from '../../src/renderer/components/Sidebar/use-sidebar-data.js';
import { profileDatabases } from '../../src/renderer/stores/key-listings.js';

const node = (id: string): TreeNode => ({ id, label: id, content: () => null });

describe('sidebar tree', () => {
  const entries = ['cart:a', 'cart:b', 'invoices', 'orders:pending:a'].map((binary) => ({ binary }));
  function tree(expanded: ReadonlySet<string>) {
    const keys = keyRows(entries, true, expanded);
    return flattenTree([{ ...node('Redis'), expanded: true, children: [
      node('Saved'), { ...node('DB 0'), expanded: true, children: [{ id: 'keys', keys, node: (row) => node(row.id) }, node('Load more')] },
    ] }]);
  }

  it('flattens branches and key ranges with sibling positions and counts', () => {
    const rows = tree(new Set(['group:cart:']));
    expect(Array.from({ length: rows.length }, (_, i) => rows.at(i)!.node.id)).toEqual([
      'Redis', 'Saved', 'DB 0', 'group:cart:', 'key:cart:a', 'key:cart:b',
      'key:invoices', 'group:orders:pending:', 'Load more',
    ]);
    expect(rows.at(4)).toMatchObject({ level: 4, parent: 3, position: 1, setSize: 2 });
    expect(rows.at(6)).toMatchObject({ level: 3, parent: 2, position: 2, setSize: 4 });
    expect(rows.at(8)).toMatchObject({ level: 3, parent: 2, position: 4, setSize: 4 });
  });

  it('moves through offscreen rows and restores focus to the nearest surviving parent', () => {
    const open = tree(new Set(['group:cart:']));
    const close = tree(new Set());
    expect(treeDestination(open, 3, 'ArrowRight')).toBe(4);
    expect(treeDestination(open, 4, 'ArrowLeft')).toBe(3);
    expect(treeDestination(open, 4, 'End')).toBe(8);
    expect(treeDestination(open, 8, 'Home')).toBe(0);
    expect(treeDestination(open, 4, 'ArrowDown')).toBe(5);
    expect(treeDestination(open, 4, 'ArrowUp')).toBe(3);
    expect(resolveFocus(close, open, 5)).toBe(3);
    expect(resolveFocus(close, open, 6)).toBe(4);
  });

  it('matches complete loaded names, including prefixes, decoded text and escaped bytes', () => {
    expect(entries.filter((entry) => matchesLoadedName(entry, 'cart:'))).toEqual(entries.slice(0, 2));
    expect(matchesLoadedName({ binary: 'opaque', label: 'Café:Invoice', keyType: 'String' }, 'café:invoice')).toBe(true);
    expect(matchesLoadedName({ binary: 'raw:\0\xff' }, '\\xff')).toBe(true);
    expect(matchesLoadedName({ binary: 'other' }, 'cart:')).toBe(false);
  });

  it('includes the profile database even if empty or INFO is denied', () => {
    expect(profileDatabases(2, [{ database: 5, keys: 1_000_000 }, { database: 0, keys: 12 }])).toEqual([
      { database: 0, keys: 12 }, { database: 2, keys: 0 }, { database: 5, keys: 1_000_000 },
    ]);
    expect(profileDatabases(2, null)).toEqual([{ database: 2, keys: null }]);
    expect(profileDatabases(2, [{ database: 2, keys: 4 }])).toEqual([{ database: 2, keys: 4 }]);
  });
});
