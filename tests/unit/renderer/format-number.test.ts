import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { formatByteSize, formatNumber } from '../../../src/renderer/format-number.js';

it('formats English counts and decimals', () => {
  expect(formatNumber(2051)).toBe('2,051');
  expect(formatNumber(100_000)).toBe('100,000');
  expect(formatNumber(3.5)).toBe('3.5');
});

it.each([
  [0, '0 B'],
  [48, '48 B'],
  [1023, '1,023 B'],
  [1024, '1 KiB'],
  [3628, '3.5 KiB'],
  [1_250_000, '1.2 MiB'],
  [1024 ** 3, '1 GiB'],
])('formats %i bytes as %s', (bytes, label) => {
  expect(formatByteSize(bytes)).toBe(label);
});

it('includes the exact byte count beside a rounded size in details', () => {
  expect(formatByteSize(3628, true)).toBe('3.5 KiB (3,628 bytes)');
  expect(formatByteSize(1_250_000, true)).toBe('1.2 MiB (1,250,000 bytes)');
  expect(formatByteSize(48, true)).toBe('48 B');
});

it('uses English formatting even when the system locale is Turkish', () => {
  const moduleUrl = new URL('../../../src/renderer/format-number.ts', import.meta.url).href;
  const output = execFileSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--input-type=module', '--eval', `
      import { formatByteSize, formatNumber } from ${JSON.stringify(moduleUrl)};
      process.stdout.write(JSON.stringify({
        local: (2051.5).toLocaleString(),
        count: formatNumber(2051),
        size: formatByteSize(3628, true),
      }));
    `,
  ], { encoding: 'utf8', env: { ...process.env, LANG: 'tr_TR.UTF-8', LC_ALL: 'tr_TR.UTF-8' } });

  expect(JSON.parse(output)).toEqual({ local: '2.051,5', count: '2,051', size: '3.5 KiB (3,628 bytes)' });
});
