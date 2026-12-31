import { redactText } from '../redaction/index.js';

export type ErrorCategory = 'Validation' | 'LocalPersistence' | 'SecureStorageFailure' | 'NotFound' | 'Unknown'
  | 'Unreachable' | 'Timeout' | 'Authentication' | 'Tls' | 'WrongClusterName' | 'WrongServerKind'
  | 'Conflict' | 'UnknownWriteOutcome' | 'ValueTooLarge' | 'ServerFull'
  | 'Cancelled' | 'ConnectionLimit' | 'Disconnected' | 'ReadOnly' | 'PermissionDenied' | 'ListingBusy' | 'ListingRefused';

export interface AppError {
  category: ErrorCategory;
  message: string;
  hint?: string;
  causeMessage?: string;
  durationMs?: number;
}

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: AppError };

export function errorMessage(error: unknown): string {
  const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
  return redactText(message);
}
