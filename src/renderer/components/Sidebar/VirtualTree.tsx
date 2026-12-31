import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyMetadata, KeyScope } from '../../../shared/domain/index.js';
import { observeKeyMetadata, scopeKey } from '../../stores/key-listings.js';
import { resolveFocus, treeDestination, type FlatTree } from './tree-model.js';

const height = 28;
const overscan = 6;

const metadataKey = (id: string, scope: KeyScope, name: string) => JSON.stringify([id, scopeKey(scope), name]);

export function VirtualTree({ tree, reveal }: { tree: FlatTree; reveal?: { index: number; request: object } }) {
  const id = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, height: 480 });
  const [details, setDetails] = useState<Map<string, KeyMetadata | null>>();
  const lastReveal = useRef<object>(null);
  const [focus, setFocus] = useState({ tree, index: 0 });
  const index = focus.tree === tree ? focus.index : resolveFocus(tree, focus.tree, focus.index);
  const first = Math.max(0, Math.floor(box.top / height) - overscan);
  const end = Math.min(tree.length, Math.ceil((box.top + box.height) / height) + overscan);
  const rows = Array.from({ length: Math.max(0, end - first) }, (_, offset) => first + offset);
  if (tree.at(index) && (index < first || index >= end)) rows.push(index);
  rows.sort((a, b) => a - b);
  const visible = rows.map((position) => ({ position, row: tree.at(position)! }));
  const names = JSON.stringify(visible.flatMap(({ position, row }) => {
    const watch = row.node.observe;
    if (!watch || watch.scope.kind !== 'redis' || position < first || position >= end || watch.entry.binary.length > 4096) return [];
    return [[watch.id, watch.scope, btoa(watch.entry.binary)]];
  }));

  useEffect(() => {
    const visible = JSON.parse(names) as [string, KeyScope, string][];
    if (!visible.length) return;
    const requests = new Map<string, { id: string; scope: KeyScope; names: string[] }>();
    for (const [id, scope, name] of visible) {
      const key = JSON.stringify([id, scope]);
      const request = requests.get(key) ?? { id, scope, names: [] };
      request.names.push(name);
      requests.set(key, request);
    }
    let current = true;
    const found = new Map<string, KeyMetadata | null>();
    const timer = window.setTimeout(() => {
      for (const { id, scope, names } of requests.values()) {
        for (let i = 0; i < names.length; i += 64) {
          const batch = names.slice(i, i + 64);
          void window.cacheg.keys.inspect(id, scope, batch, false).then((metadata) => {
            if (!current) return;
            metadata.forEach((value, index) => {
              const name = batch[index]!;
              found.set(metadataKey(id, scope, name), value);
              observeKeyMetadata(id, scope, { binary: atob(name) }, value);
            });
            setDetails(new Map(found));
          }, () => {});
        }
      }
    }, 130);
    return () => { current = false; window.clearTimeout(timer); };
  }, [names]);

  useLayoutEffect(() => {
    const element = viewport.current!;
    const resize = new ResizeObserver(() => setBox({ top: element.scrollTop, height: element.clientHeight }));
    resize.observe(element);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (focus.tree !== tree) setFocus({ tree, index });
  }, [focus.tree, tree, index]);

  const revealIndex = reveal?.index;
  const revealRequest = reveal?.request;
  useLayoutEffect(() => {
    if (!revealRequest || revealRequest === lastReveal.current || revealIndex === undefined || revealIndex < 0) return;
    lastReveal.current = revealRequest;
    const element = viewport.current!;
    const top = revealIndex * height;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + height > element.scrollTop + element.clientHeight) element.scrollTop = top + height - element.clientHeight;
    setBox({ top: element.scrollTop, height: element.clientHeight });
  }, [revealIndex, revealRequest]);

  function move(next: number) {
    if (!tree.at(next)) return;
    setFocus({ tree, index: next });
    const element = viewport.current!;
    const top = next * height;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + height > element.scrollTop + element.clientHeight) element.scrollTop = top + height - element.clientHeight;
  }

  return <div ref={viewport} className="sidebar-tree" role="tree" tabIndex={0} aria-label="Profiles, keys and saved items"
    aria-activedescendant={tree.length ? `${id}-${index}` : undefined}
    onScroll={(event) => setBox({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}
    onKeyDown={(event) => {
      if (event.currentTarget !== event.target && (event.target as HTMLElement).getAttribute('role') !== 'treeitem') return;
      const row = tree.at(index);
      if (!row) return;
      const { node } = row;
      if (event.key === 'Enter' || event.key === ' ') node.activate?.();
      else if (event.key === 'ArrowRight' && node.expanded === false) node.toggle?.();
      else if (event.key === 'ArrowLeft' && node.expanded) node.toggle?.();
      else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        document.getElementById(`${id}-${index}`)?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      } else if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        move(treeDestination(tree, index, event.key));
      } else return;
      event.preventDefault();
    }}>
    <div role="presentation" style={{ position: 'relative', height: tree.length * height }}>
      {visible.map(({ position, row }) => {
        const { node } = row;
        const watch = node.observe;
        const metadata = watch && watch.scope.kind === 'redis' && watch.entry.binary.length <= 4096
          ? details?.get(metadataKey(watch.id, watch.scope, btoa(watch.entry.binary))) : undefined;
        return <div {...node.props} key={node.id} id={`${id}-${position}`} className="explorer-tree-item"
          role="treeitem" tabIndex={-1} aria-label={node.label} aria-description={node.description} aria-selected={node.selected}
          aria-expanded={node.expanded} aria-level={row.level} aria-posinset={row.position} aria-setsize={row.setSize}
          data-tree-active={position === index || undefined} title={node.title}
          style={{ ...node.props?.style, position: 'absolute', insetInline: 0, top: position * height,
            height, paddingInlineStart: 5 + (row.level - 1) * 13 }}
          onFocus={() => setFocus({ tree, index: position })}
          onClick={() => {
            move(position);
            viewport.current?.focus({ preventScroll: true });
            node.activate?.();
          }}>
          {node.content(position === index, metadata)}
        </div>;
      })}
    </div>
  </div>;
}
