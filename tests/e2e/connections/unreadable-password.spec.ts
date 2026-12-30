import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '../fixtures/cacheg-test.js';
import { createProfile, openView } from '../helpers/ui.js';

test('a password is written only to the vault and can be kept, replaced, or cleared', async ({ cacheg }) => {
  let { page } = await cacheg.launch();
  const password = 'dummy-e2e-password-123';
  await createProfile(page, 'With password', password);
  const credentials = await page.evaluate(() => window.cacheg.connections.listProfiles());
  expect(credentials[0]).toMatchObject({ hasSecret: true });
  expect(JSON.stringify(credentials)).not.toContain(password);
  await expect(page.getByLabel('Password', { exact: true })).toHaveValue('');
  await cacheg.close();
  const db = await readFile(join(cacheg.directory, 'cacheg.db'));
  expect(db.includes(password)).toBe(false);
  page = (await cacheg.relaunch()).page;
  await openView(page, 'Connections');
  await page.getByTestId('connections-view').getByRole('button', { name: 'With password' }).click();
  const field = page.getByLabel('Password', { exact: true });
  await expect(field).toHaveAttribute('placeholder', 'Password stored');
  await page.getByLabel('Username').fill('operator');
  await page.getByRole('button', { name: 'Save Profile' }).click();
  await expect.poll(() => page.evaluate(async () => (await window.cacheg.connections.listProfiles())[0]))
    .toMatchObject({ hasSecret: true, username: 'operator' });
  await field.fill('replacement-fake-value');
  await page.getByRole('button', { name: 'Save Profile' }).click();
  await expect(field).toHaveValue('');
  await page.getByLabel('Remove stored password').check();
  await page.getByRole('button', { name: 'Save Profile' }).click();
  await expect(page.getByLabel('Remove stored password')).toHaveCount(0);
  expect((await page.evaluate(() => window.cacheg.connections.listProfiles()))[0]?.hasSecret).toBe(false);
});
