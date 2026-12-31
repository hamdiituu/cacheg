import { useEffect, useRef, useState } from 'react';
import type { ConnectionProfile, KeyDatabase, KeyScope } from '../../../shared/domain/index.js';
import { errorMessage } from '../../../shared/errors/index.js';
import { acquireListing, listingKey, onKeyChange, unfiltered, useKeyListings } from '../../stores/key-listings.js';
import { compareEntries, displayName, keyRows, type KeyEntry } from '../Keys/key-names.js';

type Catalog = { epoch: number; databases?: KeyDatabase[] | null; maps?: string[]; error?: string; loading?: boolean };
type ConnectedProfile = { profile: ConnectionProfile; epoch: number };

export function useSidebarCatalogs(open: ConnectedProfile[]) {
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const requests = useRef(new Map<string, { epoch: number; pending: boolean }>());

  async function refresh({ profile, epoch }: ConnectedProfile) {
    const id = profile.id;
    const previous = requests.current.get(id);
    if (previous?.epoch === epoch && previous.pending) return;
    const request = { epoch, pending: true };
    requests.current.set(id, request);
    setCatalogs((state) => ({ ...state, [id]: { ...(state[id]?.epoch === epoch ? state[id] : {}), epoch, loading: true, error: undefined } }));
    let result: Catalog;
    try {
      result = profile.serverType === 'hazelcast' ? { epoch, maps: await window.cacheg.keys.maps(id) }
        : { epoch, databases: await window.cacheg.keys.databases(id) };
    } catch (error) {
      result = { epoch, error: errorMessage(error) };
    }
    request.pending = false;
    if (requests.current.get(id) === request) {
      setCatalogs((state) => ({ ...state, [id]: { ...state[id], ...result, loading: false } }));
    }
  }

  useEffect(() => {
    const active = new Set(open.map(({ profile }) => profile.id));
    for (const id of requests.current.keys()) if (!active.has(id)) requests.current.delete(id);
    for (const entry of open) {
      if (entry.profile.serverType !== 'memcached' && requests.current.get(entry.profile.id)?.epoch !== entry.epoch) void refresh(entry);
    }
  });

  const latest = useRef(open);
  useEffect(() => { latest.current = open; });
  useEffect(() => {
    const currentRequests = requests.current;
    const pending = new Map<string, number>();
    const unsubscribe = onKeyChange(({ id, scope, created }) => {
      if (scope.kind !== 'redis' && !(scope.kind === 'hazelcast' && created)) return;
      window.clearTimeout(pending.get(id));
      pending.set(id, window.setTimeout(() => {
        pending.delete(id);
        const entry = latest.current.find(({ profile }) => profile.id === id);
        if (entry) void refresh(entry);
      }, 200));
    });
    return () => {
      currentRequests.clear();
      unsubscribe();
      for (const timer of pending.values()) window.clearTimeout(timer);
    };
  }, []);
  return { catalogs, refresh };
}

export function useSidebarListings(targets: { id: string; scope: KeyScope; epoch: number; refresh: number }[]) {
  const active = useRef(new Map<string, { epoch: number; listing: ReturnType<typeof acquireListing> }>());
  const handled = useRef(new Map<string, number>());
  useEffect(() => {
    const desired = new Map(targets.map((target) => [listingKey(target.id, unfiltered(target.scope)), target]));
    for (const [key, { epoch, listing }] of active.current) {
      if (desired.get(key)?.epoch === epoch) continue;
      listing.release();
      active.current.delete(key);
    }
    for (const [key, { id, scope, epoch, refresh }] of desired) {
      const restart = refresh > (handled.current.get(key) ?? 0);
      let entry = active.current.get(key);
      if (!entry) {
        entry = { epoch, listing: acquireListing(id, unfiltered(scope), true, !restart) };
        active.current.set(key, entry);
      }
      if (restart) {
        handled.current.set(key, refresh);
        entry.listing.refresh();
      }
    }
  });
  useEffect(() => {
    const handles = active.current;
    return () => {
      for (const { listing } of handles.values()) listing.release();
      handles.clear();
    };
  }, []);
  return {
    next: (key: string) => active.current.get(key)?.listing.next(),
    refresh: (key: string) => active.current.get(key)?.listing.refresh(),
  };
}

const sorted = new WeakMap<KeyEntry[], KeyEntry[]>();
export function sidebarOrder(entries: KeyEntry[]) {
  let order = sorted.get(entries);
  if (!order) {
    order = entries.slice().sort(compareEntries);
    sorted.set(entries, order);
  }
  return order;
}

type Matches = Record<string, KeyEntry[]>;
export function matchesLoadedName(entry: KeyEntry, term: string) {
  return displayName(entry).toLocaleLowerCase().includes(term);
}
export function useLoadedKeySearch(term: string, canonical: ReadonlySet<string>) {
  const listings = useKeyListings();
  const [result, setResult] = useState<{ term: string; matches: Matches }>();
  const keys = JSON.stringify([...canonical]);
  useEffect(() => {
    if (!term) return;
    let timer: number;
    const matches: Matches = {};
    const sources = (JSON.parse(keys) as string[]).flatMap((key) => {
      const listing = listings[key];
      return listing?.entries.length ? [[key, listing.prefixOrder ?? sidebarOrder(listing.entries)] as const] : [];
    });
    let source = 0;
    let offset = 0;
    function work() {
      const start = performance.now();
      while (source < sources.length) {
        const [key, names] = sources[source]!;
        const visible = matches[key] ??= [];
        const end = Math.min(names.length, offset + 256);
        for (; offset < end; offset++) {
          const name = names[offset]!;
          if (matchesLoadedName(name, term)) visible.push(name);
        }
        if (offset === names.length) { source++; offset = 0; }
        if (performance.now() - start >= 6) {
          timer = window.setTimeout(work, 0);
          return;
        }
      }
      setResult({ term, matches });
    }
    timer = window.setTimeout(work, 75);
    return () => window.clearTimeout(timer);
  }, [keys, listings, term]);
  return { listings, matches: result?.term === term ? result.matches : undefined };
}

const treeLayouts = new WeakMap<KeyEntry[], { prefixes: ReadonlySet<string>; grouped: boolean; searching: boolean; rows: ReturnType<typeof keyRows> }>();
export function sidebarKeyRows(entries: KeyEntry[], grouped: boolean, prefixes: ReadonlySet<string>, searching: boolean) {
  const previous = treeLayouts.get(entries);
  if (previous?.prefixes === prefixes && previous.grouped === grouped && previous.searching === searching) return previous.rows;
  const rows = keyRows(entries, grouped, prefixes, searching);
  treeLayouts.set(entries, { prefixes, grouped, searching, rows });
  return rows;
}
