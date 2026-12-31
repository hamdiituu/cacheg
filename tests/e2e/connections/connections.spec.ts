import { expect, test } from '../fixtures/cacheg-test.js';
import { createProfile, openView } from '../helpers/ui.js';

test('profiles can be created, searched, edited, grouped and deleted independently', async ({ cacheg }) => {
  let { page } = await cacheg.launch();
  await createProfile(page, 'Development');
  await createProfile(page, 'Staging');
  const view = () => page.getByTestId('connections-view');
  await view().getByRole('button', { name: 'New Group', exact: true }).click();
  const create = page.getByRole('dialog', { name: 'New Group' });
  await create.getByLabel('Group name').fill('Environments');
  await create.getByRole('button', { name: 'Create Group', exact: true }).click();
  await expect(create).toHaveCount(0);
  await view().getByLabel('Group', { exact: true }).selectOption({ label: 'Environments' });
  await view().getByLabel('Host', { exact: true }).fill('staging.example.test');
  await view().getByLabel('Port', { exact: true }).fill('6380');
  await view().getByLabel('Username').fill('operator');
  await view().getByLabel('Colour').fill('#294fa8');
  await view().getByLabel('TLS', { exact: true }).check();
  await view().getByLabel('Read-only').check();
  await view().getByRole('button', { name: 'Save Profile' }).click();
  await expect.poll(() => page.evaluate(async () => (await window.cacheg.connections.listProfiles()).find((p) => p.name === 'Staging')))
    .toMatchObject({ host: 'staging.example.test', port: 6380, username: 'operator', color: '#294fa8', tls: true, readOnly: true });
  const search = view().getByRole('textbox', { name: 'Search connections' });
  await search.fill('operator');
  await expect(view().getByRole('button', { name: 'Staging', exact: true })).toBeVisible();
  await expect(view().getByRole('button', { name: 'Development', exact: true })).toHaveCount(0);
  await search.clear();
  await view().getByRole('button', { name: 'Rename group Environments' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename Group' });
  await rename.getByLabel('Group name').fill('Shared');
  await rename.getByRole('button', { name: 'Rename Group', exact: true }).click();
  await expect(view().getByRole('button', { name: 'Rename group Shared' })).toBeVisible();
  const profileRow = page.getByRole('treeitem', { name: 'Staging', exact: true });
  for (const row of [profileRow, view().getByRole('button', { name: 'Staging', exact: true })]) {
    await expect(row).toHaveAccessibleDescription('disconnected');
    await expect(row.locator('.profile-dot')).toHaveCSS('border-top-color', 'rgb(41, 79, 168)');
    await expect(row.locator('.profile-dot')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  await page.getByRole('treeitem', { name: 'Shared', exact: true }).click();
  await expect(profileRow).toHaveCount(0);
  page = (await cacheg.relaunch()).page;
  await expect(page.getByRole('treeitem', { name: 'Shared', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await openView(page, 'Connections');
  await view().getByRole('button', { name: 'Staging', exact: true }).click();
  await expect(view().getByLabel('Host', { exact: true })).toHaveValue('staging.example.test');
  page.once('dialog', (dialog) => void dialog.accept());
  await view().getByRole('button', { name: 'Delete group Shared' }).click();
  await expect(view().getByRole('button', { name: 'Delete group Shared' })).toHaveCount(0);
  await expect(view().getByRole('button', { name: 'Staging', exact: true })).toBeVisible();
  expect((await page.evaluate(() => window.cacheg.connections.listProfiles())).find((p) => p.name === 'Staging')?.groupId).toBeNull();
  page.once('dialog', (dialog) => void dialog.accept());
  await view().getByRole('button', { name: 'Delete Profile' }).click();
  await expect(view().getByRole('button', { name: 'Staging', exact: true })).toHaveCount(0);
  await expect(view().getByRole('button', { name: 'Development', exact: true })).toBeVisible();
  await expect(view().getByRole('button', { name: /Test Connection|^Connect$/i })).toHaveCount(0);
});

test('Explorer actions preserve a draft until discard is confirmed and duplicate only public fields', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await createProfile(page, 'Production', 'fake-original-secret');
  await createProfile(page, 'Staging');
  const explorer = page.getByRole('navigation', { name: 'Explorer', exact: true });
  const view = page.getByTestId('connections-view');
  await view.getByLabel('Host', { exact: true }).fill('local-draft.example.test');
  const production = explorer.getByRole('treeitem', { name: 'Production', exact: true });
  await production.click();
  await expect(view.getByLabel('Host', { exact: true })).toHaveValue('local-draft.example.test');
  await expect(production.getByRole('button', { name: 'Connect', exact: true })).toBeDisabled();
  const gear = production.getByRole('button', { name: 'Connection settings for Production' });
  page.once('dialog', (dialog) => void dialog.dismiss());
  await gear.click();
  await expect(view.getByLabel('Host', { exact: true })).toHaveValue('local-draft.example.test');
  page.once('dialog', (dialog) => void dialog.accept());
  await gear.click();
  await expect(view.getByLabel('Name', { exact: true })).toHaveValue('Production');
  await production.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate Connection…', exact: true }).click();
  const duplicate = page.getByRole('dialog', { name: 'Duplicate Connection' });
  await duplicate.getByLabel('Name', { exact: true }).fill('Production copy');
  await duplicate.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await expect(explorer.getByRole('treeitem', { name: 'Production copy', exact: true })).toBeVisible();
  const profiles = await page.evaluate(() => window.cacheg.connections.listProfiles());
  expect(profiles.find((profile) => profile.name === 'Production copy')).toMatchObject({
    host: 'localhost', port: 6379, hasSecret: false,
  });
  expect(profiles.find((profile) => profile.name === 'Production')?.hasSecret).toBe(true);
});
