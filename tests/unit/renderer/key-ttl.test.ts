import { expect, it } from 'vitest';
import { formatKeyTtl } from '../../../src/renderer/components/Keys/key-ttl.js';

const now = 1_800_000_000_000;

it.each([
  [-5000, '0 s'],
  [-1, '0 s'],
  [0, '0 s'],
  [1, '1 s'],
  [45_000, '45 s'],
  [59_000, '59 s'],
  [59_001, '1 min'],
  [60_000, '1 min'],
  [61_000, '1 min 1 s'],
  [1_783_000, '29 min 43 s'],
  [3_599_000, '59 min 59 s'],
  [3_600_000, '1 h'],
  [7_501_000, '2 h 5 min'],
  [86_399_000, '23 h 59 min'],
  [86_400_000, '1 d'],
  [86_460_000, '1 d 1 min'],
  [273_601_000, '3 d 4 h'],
] as const)('formats a TTL with %i milliseconds left as %s', (remaining, shown) => {
  expect(formatKeyTtl({ state: 'expiresAt', millis: now + remaining }, now)).toBe(shown);
});

it('preserves the labels for persistent and unavailable TTLs', () => {
  expect(formatKeyTtl({ state: 'persistent' }, now)).toBe('No expiry');
  expect(formatKeyTtl({ state: 'unavailable' }, now)).toBe('Unavailable');
});
