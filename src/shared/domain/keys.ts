export const KEY_VIEWS = ['list', 'table'] as const;
export type KeyView = typeof KEY_VIEWS[number];

export type KeyScope =
  | { kind: 'redis'; database: number }
  | { kind: 'memcached' }
  | { kind: 'hazelcast'; map: string };

export interface KeySearch {
  scope: KeyScope;
  pattern: string;
  keyType: string | null;
}

export type KeyTtl = { state: 'unavailable' | 'persistent' } | { state: 'expiresAt'; millis: number };

export interface KeyMetadata {
  kind: string;
  ttl: KeyTtl;
  size: number | null;
  sizeKind: 'memory' | 'item' | 'value' | 'serialized value';
  exists: boolean;
}

export interface KeyName {
  /** Base64 of the exact server key. For Hazelcast this is the complete HeapData. */
  bytes: string;
  label?: string;
  keyType?: string;
  snapshot?: KeyMetadata;
}

export interface KeyPage {
  keys: KeyName[];
  hasMore: boolean;
  capped: boolean;
  keyLimit: number;
  byteLimit: number;
}
