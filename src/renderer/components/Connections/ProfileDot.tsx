import type { ConnectionState } from '../../../shared/domain/index.js';

export function ProfileDot({ color, status }: { color: string | null; status: ConnectionState['status'] }) {
  return <span className="profile-dot" aria-hidden="true" style={{
    borderColor: color ?? undefined,
    backgroundColor: status === 'connected' ? color ?? 'var(--color-accent-text)' : undefined,
  }} />;
}
