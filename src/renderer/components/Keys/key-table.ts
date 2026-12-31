import type { KeyMetadata, KeyScope } from '../../../shared/domain/index.js';
import { displayName, type KeyEntry } from './key-names.js';

export const keyColumns = {
  name: { title: 'Name', width: 400 },
  type: { title: 'Type', width: 128 },
  ttl: { title: 'Remaining time', width: 128 },
  size: { title: 'Size', width: 116 },
} as const;

export type KeyColumn = keyof typeof keyColumns;
export type KeySort = { column: KeyColumn; direction: 'ascending' | 'descending' };

const metadataColumns = ['name', 'type', 'ttl', 'size'] as const;
const hazelcastColumns = ['name', 'type'] as const;

export function tableColumns(scope: KeyScope['kind']): readonly KeyColumn[] {
  return scope === 'hazelcast' ? hazelcastColumns : metadataColumns;
}

export function tableDetail(
  entry: KeyEntry, scope: KeyScope['kind'], metadata: ReadonlyMap<string, KeyMetadata>,
): KeyMetadata | undefined {
  return scope === 'memcached' ? entry.snapshot : metadata.get(entry.binary);
}

export function tableName(entry: KeyEntry): string {
  return displayName(entry, 0, entry.binary.length > 4096);
}

export function sortKeys(
  entries: KeyEntry[], scope: KeyScope['kind'], sort: KeySort, metadata: ReadonlyMap<string, KeyMetadata>, now = Date.now(),
): KeyEntry[] {
  const direction = sort.direction === 'ascending' ? 1 : -1;
  const compare = (a: string | number, b: string | number) => direction * (a < b ? -1 : a > b ? 1 : 0);
  if (sort.column === 'name') {
    return entries.slice().sort((a, b) => compare(a.label ?? a.binary, b.label ?? b.binary) || compare(a.binary, b.binary));
  }

  // Capture only what is known at this action. Later replies update cells,
  // and both directions leave unknown keys at the end in arrival order.
  const known: { entry: KeyEntry; value: string | number }[] = [];
  const unknown: KeyEntry[] = [];
  for (const entry of entries) {
    const detail = tableDetail(entry, scope, metadata);
    let value: string | number | null | undefined;
    if (detail && (!detail.exists || (detail.ttl.state === 'expiresAt' && detail.ttl.millis <= now))) {
      unknown.push(entry);
      continue;
    }
    if (sort.column === 'type') value = entry.keyType ?? (detail?.exists ? detail.kind : undefined);
    else if (sort.column === 'size') value = detail?.size;
    else if (detail?.ttl.state === 'expiresAt') value = detail.ttl.millis;
    else if (detail?.ttl.state === 'persistent') value = Infinity;
    if (value == null) unknown.push(entry);
    else known.push({ entry, value });
  }
  known.sort((a, b) => compare(a.value, b.value));
  return known.map(({ entry }) => entry).concat(unknown);
}

export type Comparison = 'less' | 'more';
export type KeyFilters = {
  name?: string;
  type?: string;
  ttl?: { mode: 'persistent' } | { mode: Comparison; value: number; unit: 's' | 'min' | 'h' | 'd' };
  size?: { mode: Comparison; value: number; unit: 'B' | 'KiB' | 'MiB' | 'GiB' };
};

export const durationUnits = { s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 };
export const sizeUnits = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };

export function detailRequirement(scope: KeyScope['kind'], filters: KeyFilters, sort?: KeySort): 0 | 1 | 2 {
  if (scope !== 'redis') return 0;
  if (filters.size || sort?.column === 'size') return 2;
  return filters.type || filters.ttl || sort?.column === 'type' || sort?.column === 'ttl' ? 1 : 0;
}

function compares(actual: number, mode: Comparison, limit: number): boolean {
  return mode === 'less' ? actual < limit : actual > limit;
}

export function filterKeys(
  entries: KeyEntry[], scope: KeyScope['kind'], filters: KeyFilters, cache: ReadonlyMap<string, KeyMetadata>,
  sizes: ReadonlySet<string>, now: number,
): KeyEntry[] {
  const { name, type, ttl, size } = filters;
  if (!name && !type && !ttl && !size) return entries;
  const needle = name?.toLowerCase();
  return entries.filter((entry) => {
    if (needle && !tableName(entry).toLowerCase().includes(needle)) return false;
    if (!type && !ttl && !size) return true;
    const detail = tableDetail(entry, scope, cache);
    if (type && type !== (entry.keyType ?? detail?.kind)) return false;
    if (!ttl && !size && scope === 'hazelcast') return true;
    if (!detail?.exists || (detail.ttl.state === 'expiresAt' && detail.ttl.millis <= now)) return false;
    if (ttl) {
      if (ttl.mode === 'persistent') {
        if (detail.ttl.state !== 'persistent') return false;
      } else if (detail.ttl.state !== 'expiresAt' ||
        !compares(detail.ttl.millis - now, ttl.mode, ttl.value * durationUnits[ttl.unit])) return false;
    }
    return !size || ((scope !== 'redis' || sizes.has(entry.binary)) && detail.size != null &&
      compares(detail.size, size.mode, size.value * sizeUnits[size.unit]));
  });
}
