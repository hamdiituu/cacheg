import { expect, it } from 'vitest';
import { errorMessage } from '../../../src/shared/errors/index.js';

it('keeps useful error text while redacting credentials', () => {
  expect(errorMessage({ category: 'Validation', message: 'Failed at rediss://u:p@host' })).toBe('Failed at rediss://<redacted>@host');
  expect(errorMessage(new Error('could not save token=fake'))).toBe('could not save token=<redacted>');
  expect(errorMessage('offline')).toBe('offline');
});
