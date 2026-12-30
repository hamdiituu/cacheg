import { expect, it } from 'vitest';
import { DEFAULT_PROFILE, profileFields, profileInput } from '../../../src/renderer/components/Connections/connection-draft.js';

it('builds typed profile fields and keeps the password out of the form state', () => {
  const fields = { ...DEFAULT_PROFILE, name: ' Office ', host: ' [::1] ', port: 6380, tls: true };
  const input = profileInput(fields, 'exact password ', false);
  expect(input).toMatchObject({ name: 'Office', host: '[::1]', tls: true, secret: { action: 'replace', password: 'exact password ' } });
  const edit = profileFields({ ...input, id: 'p', hasSecret: true, createdAt: 0, updatedAt: 0 });
  expect(edit).not.toHaveProperty('secret');
  expect(profileInput(edit, '', false).secret).toEqual({ action: 'keep' });
  expect(profileInput(edit, '', true).secret).toEqual({ action: 'clear' });
});

it('rejects credentialed addresses and invalid ports', () => {
  const fields = { ...DEFAULT_PROFILE, name: 'Valid' };
  for (const port of [0, 65536, 10.5, Infinity, NaN]) expect(() => profileInput({ ...fields, port }, '', false)).toThrow(/port/);
  expect(() => profileInput({ ...fields, host: 'redis://user:pass@localhost' }, '', false)).toThrow(/hostname/);
});
