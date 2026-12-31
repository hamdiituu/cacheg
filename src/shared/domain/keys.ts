export const KEY_VIEWS = ['list', 'table'] as const;
export type KeyView = typeof KEY_VIEWS[number];

export type KeyScope =
  | { kind: 'redis'; database: number }
  | { kind: 'memcached' }
  | { kind: 'hazelcast'; map: string };

export interface KeyDatabase {
  database: number;
  keys: number;
}

export interface KeySearch {
  scope: KeyScope;
  pattern: string;
  keyType: string | null;
}

export type KeyTtl = { state: 'unavailable' | 'persistent' }
  | { state: 'expiresAt' | 'estimatedAt'; millis: number }
  | { state: 'distantExpiry'; millis: string };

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

export const VALUE_VIEWS = ['plain', 'table'] as const;
export type ValueView = typeof VALUE_VIEWS[number];

export const VALUE_PREVIEW = 64 * 1024;
export const VALUE_MAX_BYTES = 2 * 1024 * 1024;
export const VALUE_MAX_ROWS = 10_000;
export const VALUE_COLLECTION_BYTES = 8 * 1024 * 1024;
export const VALUE_ROW_BYTES = 256 * 1024;

export type ValueCell =
  | { kind: 'bytes'; value: string }
  | { kind: 'text'; value: string }
  | { kind: 'fields'; value: [string, string][] }
  | { kind: 'omitted'; value: number };

export interface SingleValue {
  bytes: string;
  decoded?: string;
  rawOnly: boolean;
  typeId?: number;
  truncated: boolean;
  flags?: string;
}

export interface ValueRequest {
  scope: KeyScope;
  name: string;
  full: boolean;
  expectedType?: string;
}

export interface ValuePage {
  status: 'ready' | 'changed' | 'missing' | 'unsupported' | 'large';
  metadata: KeyMetadata | null;
  single: SingleValue | null;
  rows: ValueCell[][];
  total: number | null;
  hasMore: boolean;
  capped: boolean;
  omitted: number;
  writable: boolean;
  writeBlocked?: string;
}


export type ValueFormat = 'text' | 'json' | 'hex';
export type EncodedValue = { format: ValueFormat; text: string };
export type EditableKind = 'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream' | 'item' | 'boolean'
  | 'byte' | 'short' | 'integer' | 'long' | 'float' | 'double' | 'json' | 'biginteger' | 'bigdecimal';
/** One member, or one field of a stream entry. An ID starts a new entry and `*` lets the server choose it. */
export type KeyWriteItem = { member?: EncodedValue; value?: EncodedValue; score?: string; id?: string };
export const KEY_WRITE_ITEMS = 200;
export const JSON_KEY_TYPE = 'ReJSON-RL';
export type KeyWrite = {
  action: 'create' | 'save' | 'addItem' | 'saveItem' | 'deleteItem' | 'delete' | 'ttl';
  kind: EditableKind;
  value?: EncodedValue;
  member?: EncodedValue;
  target?: string;
  score?: string;
  items?: KeyWriteItem[];
  ttl?: string;
  scope?: KeyScope;
  name?: string;
};

export const KEY_PREVIEW_BATCH = 32;
export type KeyPreview =
  | { status: 'single'; value: SingleValue }
  | { status: 'collection'; kind: string; rows: ValueCell[][] }
  | { status: 'gone' | 'large' | 'unavailable' };
