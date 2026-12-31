import { create } from 'zustand';
import type { KeyDatabase, KeyMetadata, KeyPage, KeyScope, KeySearch } from '../../shared/domain/index.js';
import { errorMessage } from '../../shared/errors/index.js';
import { startListing } from '../components/Keys/key-listing.js';
import { compareEntries, keyBytes, mergeEntries, type KeyEntry } from '../components/Keys/key-names.js';

export const scopeKey = (scope: KeyScope) => scope.kind === 'redis' ? `db:${scope.database}`
  : scope.kind === 'hazelcast' ? `map:${scope.map}` : 'memcached';
export const unfiltered = (scope: KeyScope): KeySearch => ({ scope, pattern: '', keyType: null });
export const listingKey = (id: string, search: KeySearch) =>
  JSON.stringify([id, scopeKey(search.scope), search.scope.kind === 'redis' && search.pattern === '*' ? '' : search.pattern, search.keyType]);

export type ListingState = {
  entries: KeyEntry[];
  prefixOrder: KeyEntry[] | null;
  page?: Omit<KeyPage, 'keys'>;
  loading: boolean;
  stopped: boolean;
  error: string;
};

export const emptyListing: ListingState = { entries: [], prefixOrder: null, loading: false, stopped: false, error: '' };
export const useKeyListings = create<Record<string, ListingState>>()(() => ({}));

class Listing {
  readonly key: string;
  readonly users = new Set<symbol>();
  retained = false;
  private session?: ReturnType<typeof startListing>;
  private pending: KeyEntry[] = [];
  private page?: ListingState['page'];
  private timer?: number;
  private changes = new Set<string>();

  constructor(readonly id: string, readonly search: KeySearch) {
    this.key = listingKey(id, search);
  }

  get state() { return useKeyListings.getState()[this.key] ?? emptyListing; }

  private publish(state: ListingState) {
    useKeyListings.setState({ [this.key]: state });
  }

  private flush(settled = false) {
    window.clearTimeout(this.timer);
    this.timer = undefined;
    const state = this.state;
    const added = this.pending.filter((entry) => !this.changes.has(entry.binary));
    const entries = added.length ? state.entries.concat(added) : state.entries;
    let prefixOrder = state.prefixOrder;
    if (prefixOrder && added.length) prefixOrder = mergeEntries(prefixOrder, added, true);
    else if (!prefixOrder && settled && this.search.scope.kind === 'memcached') prefixOrder = entries.slice().sort(compareEntries);
    if (entries !== state.entries || prefixOrder !== state.prefixOrder || this.page) {
      this.publish({ ...state, entries, prefixOrder, page: this.page ?? state.page });
    }
    this.pending = [];
    this.page = undefined;
  }

  restart() {
    this.cancel();
    this.changes.clear();
    this.publish({ ...emptyListing, prefixOrder: this.search.scope.kind === 'redis' ? [] : null });
    if (!this.users.size) return;
    this.session = startListing(this.id, this.search, ({ keys, ...info }) => {
      for (const { bytes, ...key } of keys) this.pending.push({ binary: atob(bytes), ...key });
      this.page = info;
      if (this.timer === undefined) this.timer = window.setTimeout(() => this.flush(), 48);
    }, (error) => {
      this.publish({ ...this.state, error: errorMessage(error) });
    }, (loading) => {
      if (!loading) this.flush(true);
      this.publish({ ...this.state, loading });
      if (!loading && (this.state.error || this.state.page?.hasMore === false)) this.cancel();
    });
    this.next();
  }

  next() { void this.session?.next(); }

  snapshot() {
    this.flush(true);
    return this.state;
  }

  stop() {
    this.flush(true);
    this.cancel();
    this.publish({ ...this.state, loading: false, stopped: true });
  }

  cancel() {
    this.session?.stop();
    this.session = undefined;
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = [];
    this.page = undefined;
  }

  resume() {
    if (!this.session && (this.state.stopped || !this.state.page) && !this.state.error) this.restart();
  }

  change(entry: KeyEntry, metadata: KeyMetadata | null | undefined, created: boolean) {
    const state = this.state;
    const next = applyListingChange(state, this.search, entry, metadata, created);
    if (metadata === null || next.entries.length > state.entries.length) this.changes.add(entry.binary);
    if (next !== state) this.publish(next);
    if (created && next === state && this.search.scope.kind === 'redis' && (this.search.pattern || this.search.keyType) && this.users.size) {
      this.restart();
    }
  }
}

export function applyListingChange(state: ListingState, search: KeySearch, entry: KeyEntry, metadata: KeyMetadata | null | undefined, created: boolean) {
  const removed = metadata === null;
  const present = state.entries.some((item) => item.binary === entry.binary);
  const include = created && !present && !search.keyType && (
    !search.pattern || search.scope.kind === 'redis' && search.pattern === '*'
    || search.scope.kind === 'memcached' && entry.binary.includes(atob(keyBytes(search.pattern)))
  );
  if (!present && (!include || state.page?.capped || state.entries.length >= (state.page?.keyLimit ?? 100_000))) return state;
  if (include && state.entries.reduce((bytes, item) => bytes + item.binary.length, entry.binary.length) > (state.page?.byteLimit ?? 16 * 1024 * 1024)) return state;
  const replace = (items: KeyEntry[], sorted: boolean) => removed ? items.filter((item) => item.binary !== entry.binary)
    : include ? mergeEntries(items, [entry], sorted)
      : metadata && search.scope.kind === 'memcached'
        ? items.map((item) => item.binary === entry.binary ? { ...item, snapshot: metadata } : item)
        : items;
  const entries = replace(state.entries, false);
  if (entries === state.entries) return state;
  return { ...state, entries, prefixOrder: state.prefixOrder && replace(state.prefixOrder, true) };
}

const listings = new Map<string, Listing>();
function remove(listing: Listing) {
  listing.cancel();
  listings.delete(listing.key);
  const next = { ...useKeyListings.getState() };
  delete next[listing.key];
  useKeyListings.setState(next, true);
}

export function acquireListing(id: string, search: KeySearch, retain = false, load = true) {
  const key = listingKey(id, search);
  let listing = listings.get(key);
  if (!listing) {
    listing = new Listing(id, search);
    listings.set(key, listing);
  }
  const resource = listing;
  const user = Symbol();
  resource.users.add(user);
  resource.retained ||= retain;
  if (load) resource.resume();
  const release = (stop = false) => {
    if (!resource.users.delete(user) || resource.users.size || listings.get(key) !== resource) return;
    if (!resource.retained && !stop) remove(resource);
    else if (resource.state.loading || resource.state.page?.hasMore) resource.stop();
  };
  return {
    next: () => { if (resource.users.has(user)) resource.next(); },
    refresh: () => { if (resource.users.has(user)) resource.restart(); },
    stop: () => {
      const snapshot = resource.snapshot();
      release(true);
      return snapshot;
    },
    release: () => {
      release();
      if (!resource.users.size && !resource.retained && listings.get(key) === resource) remove(resource);
    },
  };
}

export function clearKeyListings(id: string) {
  for (const listing of listings.values()) if (listing.id === id) remove(listing);
  for (const [key, expiry] of expiries) {
    if (expiry.id !== id) continue;
    window.clearTimeout(expiry.timer);
    expiries.delete(key);
  }
}

export type KeyChange = {
  id: string; scope: KeyScope; entry: KeyEntry; removed?: boolean; source?: string;
  metadata?: KeyMetadata | null; created?: boolean;
};
const listeners = new Set<(change: KeyChange) => void>();
export function onKeyChange(listener: (change: KeyChange) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishKeyChange(change: KeyChange, metadata?: KeyMetadata | null, created = false) {
  for (const listing of listings.values()) {
    if (listing.id === change.id && scopeKey(listing.search.scope) === scopeKey(change.scope)) {
      listing.change(change.entry, metadata, created);
    }
  }
  for (const listener of listeners) listener({ ...change, metadata, created });
}

const expiries = new Map<string, { id: string; timer: number; deadline: number }>();

export function observeKeyMetadata(id: string, scope: KeyScope, entry: KeyEntry, metadata: KeyMetadata | null) {
  const name = btoa(entry.binary);
  const key = JSON.stringify([id, scopeKey(scope), name]);
  const previous = expiries.get(key);
  const deadline = metadata?.ttl.state === 'expiresAt' || metadata?.ttl.state === 'estimatedAt' ? metadata.ttl.millis : undefined;
  if (metadata?.exists && scope.kind === 'memcached') {
    for (const listing of listings.values()) {
      if (listing.id === id && listing.search.scope.kind === 'memcached') listing.change(entry, metadata, false);
    }
  }
  if (deadline !== undefined && previous && Math.abs(previous.deadline - deadline) < 500) return;
  window.clearTimeout(previous?.timer);
  expiries.delete(key);
  if (!metadata || !metadata.exists) {
    if (previous || [...listings.values()].some((listing) => listing.id === id
      && scopeKey(listing.search.scope) === scopeKey(scope) && listing.state.entries.some((item) => item.binary === entry.binary))) {
      publishKeyChange({ id, scope, entry, removed: true }, null);
    }
    return;
  }
  if (deadline === undefined || deadline - Date.now() > 2_147_483_000) return;
  const timer = window.setTimeout(() => {
    void window.cacheg.keys.inspect(id, scope, [name], false).then(([checked]) => {
      if (expiries.get(key)?.timer !== timer) return;
      if (checked?.exists) expiries.delete(key);
      if (checked) observeKeyMetadata(id, scope, entry, checked);
    }, () => { if (expiries.get(key)?.timer === timer) expiries.delete(key); });
  }, Math.max(250, deadline - Date.now() + 100));
  expiries.set(key, { id, timer, deadline });
}

export function profileDatabases(database: number, reported: readonly KeyDatabase[] | null) {
  const result: { database: number; keys: number | null }[] = [...(reported ?? [])];
  if (!result.some((item) => item.database === database)) result.push({ database, keys: reported === null ? null : 0 });
  return result.sort((a, b) => a.database - b.database);
}
