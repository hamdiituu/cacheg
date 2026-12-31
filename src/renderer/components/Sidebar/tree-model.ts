import type { HTMLAttributes, ReactNode } from 'react';
import type { KeyMetadata, KeyScope } from '../../../shared/domain/index.js';
import type { keyRows, KeyRow, KeyEntry } from '../Keys/key-names.js';

export type TreeNode = {
  id: string;
  label: string;
  title?: string;
  description?: string;
  selected?: boolean;
  expanded?: boolean;
  observe?: { id: string; scope: KeyScope; entry: KeyEntry };
  children?: TreeChild[];
  activate?(): void;
  toggle?(): void;
  content(active: boolean, metadata?: KeyMetadata | null): ReactNode;
  props?: HTMLAttributes<HTMLDivElement>;
};

type KeyRange = {
  id: string;
  keys: ReturnType<typeof keyRows>;
  node(row: KeyRow): TreeNode;
};
export type TreeChild = TreeNode | KeyRange;

type Segment = { start: number; length: number; level: number; parent: number; position: number; setSize: number } & (
  { node: TreeNode } | { range: KeyRange }
);
export type FlatRow = {
  node: TreeNode; level: number; parent: number; position: number; setSize: number;
  range?: string; key?: KeyRow;
};

export function flattenTree(roots: TreeChild[]) {
  const segments: Segment[] = [];
  const nodes = new Map<string, number>();
  const ranges = new Map<string, Segment & { range: KeyRange }>();
  let length = 0;

  function append(children: TreeChild[], parent: number, level: number) {
    const setSize = children.reduce((sum, child) => sum + ('keys' in child ? child.keys.rootSize : 1), 0);
    let position = 1;
    for (const child of children) {
      const start = length;
      if ('keys' in child) {
        if (!child.keys.length) continue;
        const segment = { start, length: child.keys.length, parent, level, position, setSize, range: child };
        segments.push(segment);
        ranges.set(child.id, segment);
        length += child.keys.length;
        position += child.keys.rootSize;
      } else {
        segments.push({ start, length: 1, parent, level, position, setSize, node: child });
        nodes.set(child.id, start);
        length++;
        position++;
        if (child.expanded && child.children?.length) append(child.children, start, level + 1);
      }
    }
  }
  append(roots, -1, 1);

  return {
    length,
    indexOfKey(range: string, entry: KeyEntry) {
      const segment = ranges.get(range);
      const index = segment?.range.keys.indexOf({ id: 'key:' + entry.binary, depth: 0, offset: 0, parent: -1, entry }) ?? -1;
      return index < 0 || !segment ? -1 : segment.start + index;
    },
    indexOf(row: FlatRow) {
      if (!row.range || !row.key) return nodes.get(row.node.id) ?? -1;
      const segment = ranges.get(row.range);
      if (!segment) return -1;
      const index = segment.range.keys.indexOf(row.key);
      return index < 0 ? -1 : segment.start + index;
    },
    at(index: number): FlatRow | undefined {
      let low = 0;
      let high = segments.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const segment = segments[middle]!;
        if (index < segment.start) high = middle;
        else if (index >= segment.start + segment.length) low = middle + 1;
        else {
          if ('node' in segment) return { node: segment.node, level: segment.level, parent: segment.parent,
            position: segment.position, setSize: segment.setSize };
          const key = segment.range.keys.at(index - segment.start)!;
          return {
            node: segment.range.node(key), key, range: segment.range.id, level: segment.level + key.depth,
            parent: key.parent < 0 ? segment.parent : segment.start + key.parent,
            position: key.parent < 0 ? segment.position + key.position - 1 : key.position,
            setSize: key.parent < 0 ? segment.setSize : key.setSize,
          };
        }
      }
    },
  };
}

export type FlatTree = ReturnType<typeof flattenTree>;

export function resolveFocus(next: FlatTree, previous: FlatTree, index: number) {
  for (let row = previous.at(index); row; row = previous.at(row.parent)) {
    const found = next.indexOf(row);
    if (found >= 0) return found;
  }
  return Math.max(0, Math.min(index, next.length - 1));
}

export function treeDestination(tree: FlatTree, index: number, key: string) {
  const row = tree.at(index);
  switch (key) {
    case 'ArrowDown': return Math.min(tree.length - 1, index + 1);
    case 'ArrowUp': return Math.max(0, index - 1);
    case 'Home': return 0;
    case 'End': return tree.length - 1;
    case 'ArrowRight': return tree.at(index + 1)?.parent === index ? index + 1 : index;
    case 'ArrowLeft': return row && row.parent >= 0 ? row.parent : index;
    default: return index;
  }
}
