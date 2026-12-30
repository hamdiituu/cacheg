export const AUDIT_CATEGORIES = ['connection', 'saved', 'settings'] as const;

export const AUDIT_STATUSES = [
  'running',
  'success',
  'error',
  'cancelled',
  'interrupted',
] as const;

export const AUDIT_ORIGINS = ['user', 'background', 'system'] as const;
export const AUDIT_OPERATION_CLASSES = ['write', 'connection'] as const;

export type AuditCategory = typeof AUDIT_CATEGORIES[number];
export type AuditStatus = typeof AUDIT_STATUSES[number];
export type AuditOrigin = typeof AUDIT_ORIGINS[number];
export type AuditOperationClass = typeof AUDIT_OPERATION_CLASSES[number];

export interface AuditLogEntry {
  id: string;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  connectionId?: string;
  connectionName: string;
  category: AuditCategory;
  action: string;
  origin: AuditOrigin;
  operationClass: AuditOperationClass;
  status: AuditStatus;
  summary: string;
  detail?: Record<string, unknown>;
  errorCategory?: string;
  errorMessage?: string;
}

export interface AuditFilter {
  text?: string;
  connectionId?: string;
  category?: AuditCategory;
  action?: string;
  origin?: AuditOrigin;
  status?: AuditStatus;
  fromTs?: number;
  toTs?: number;
}

export interface AuditListPage {
  entries: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

export interface AuditSummary {
  total: number;
  writes: number;
  connections: number;
  errors: number;
  averageDurationMs: number;
  byCategory: Array<{ key: string; count: number }>;
  byConnection: Array<{ connectionId?: string; connectionName: string; count: number }>;
  timeline: Array<{ bucketStart: number; count: number; errors: number }>;
  health: { healthy: boolean; message?: string };
}

export type AuditBucket = 'hour' | 'day';

export interface AuditChangedEvent {
  kind: 'created' | 'updated' | 'deleted' | 'cleared' | 'health';
  entryId?: string;
}
