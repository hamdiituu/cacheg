import type { KeyTtl } from '../../../shared/domain/index.js';
import { formatNumber } from '../../format-number.js';

const units = [[86_400, 'd'], [3600, 'h'], [60, 'min'], [1, 's']] as const;

export function formatKeyTtl(ttl: KeyTtl, now = Date.now()): string {
  if (ttl.state === 'distantExpiry') return `Expires at ${ttl.millis} Unix ms`;
  if (!('millis' in ttl)) return ttl.state === 'persistent' ? 'No expiry' : 'Unavailable';

  let seconds = Math.ceil((ttl.millis - now) / 1000);
  if (seconds <= 0) return '0 s';

  const parts: string[] = [];
  for (const [duration, unit] of units) {
    const count = Math.floor(seconds / duration);
    if (count === 0) continue;
    parts.push(`${formatNumber(count)} ${unit}`);
    if (parts.length === 2) break;
    seconds %= duration;
  }
  return parts.join(' ');
}
