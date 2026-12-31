import type { KeyDatabase } from './keys.js';

export type ConsoleReply =
  | { kind: 'nil' }
  | { kind: 'text' | 'binary' | 'number' | 'error'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'array' | 'set'; value: ConsoleReply[] }
  | { kind: 'map'; value: [ConsoleReply, ConsoleReply][] };

export type ConsoleOutput =
  | { status: 'reply'; database: number | null; reply: ConsoleReply; remember: boolean; failed: boolean }
  | { status: 'failure'; database: number | null; message: string; remember: boolean }
  | { status: 'confirmation'; token: string; command: string; connection: string };

export type ConfirmationKind = 'redis' | 'memcached';
export type ConsoleCommands = Record<ConfirmationKind, { commands: string[]; defaults: string[] }>;

export interface ConsoleSuggestion { name: string; description: string }

export interface ServerSummary {
  version: string | null;
  mode: string | null;
  uptimeSeconds: number | null;
  memoryBytes: number | null;
  memoryLimitBytes: number | null;
  clients: number | null;
  databases: KeyDatabase[] | null;
  hitRate: number | null;
  items: number | null;
  evictions: number | null;
  members: number | null;
  maps: { name: string; size: number | null }[] | null;
  mapLimit: number | null;
  mapsLimited: boolean;
}
