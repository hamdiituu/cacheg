import type { AppError } from '../errors/index.js';

export const SERVER_TYPES = ['redis', 'valkey', 'memcached', 'hazelcast'] as const;
export type ServerType = typeof SERVER_TYPES[number];
export const SERVER_LABELS: Record<ServerType, string> = {
  redis: 'Redis', valkey: 'Valkey', memcached: 'Memcached', hazelcast: 'Hazelcast',
};
export const DEFAULT_PORTS: Record<ServerType, number> = {
  redis: 6379, valkey: 6379, memcached: 11211, hazelcast: 5701,
};

export function supportsPassword(type: ServerType): boolean {
  return type === 'redis' || type === 'valkey';
}

export interface ConnectionGroup {
  id: string;
  name: string;
  collapsed: boolean;
  sortOrder: number;
  createdAt: number;
}

export interface ConnectionFields {
  name: string;
  groupId: string | null;
  color: string | null;
  serverType: ServerType;
  host: string;
  port: number;
  username: string;
  tls: boolean;
  caFile: string | null;
  tlsInsecure: boolean;
  database: number;
  clusterName: string;
  readOnly: boolean;
}

export interface ConnectionProfile extends ConnectionFields {
  id: string;
  hasSecret: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PasswordChange = { action: 'keep' | 'clear' } | { action: 'replace'; password: string };
export type ProfileInput = ConnectionFields & { secret: PasswordChange };

export interface ServerDetails {
  serverType: ServerType;
  version: string | null;
  address: string;
  mode: string | null;
  /** The server offers the JSON document type. */
  json?: boolean;
  durationMs: number;
}
export type ConnectionState =
  | { status: 'disconnected'; idleSeconds?: number }
  | { status: 'connecting' }
  | { status: 'connected'; server: ServerDetails; connectedAt: number }
  | { status: 'error'; error: AppError; durationMs: number };
export interface ConnectionEvent {
  id: string;
  state: ConnectionState;
}
