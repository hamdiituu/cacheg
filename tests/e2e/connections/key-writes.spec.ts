import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { startRedis, seedRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';

test.describe.configure({ timeout: 35_000 });

async function setup(page: Page, port: number, readOnly = false) {
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Edits fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  if (readOnly) {
    const checkbox = profiles.getByLabel('Read-only');
    await checkbox.press('Space');
    await expect(checkbox).toBeChecked();
  }
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  const connect = profiles.getByRole('button', { name: 'Connect', exact: true });
  await expect(connect).toBeEnabled();
  await connect.press('Enter');
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('treeitem', { name: /^alpha/ }).click();
  return { keys, details: keys.getByRole('region', { name: 'Key details' }) };
}

test('keeps the exact draft through a conflict and only overwrites after review', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original']]);
  const { page } = await cacheg.launch();
  const { details } = await setup(page, port);
  await details.getByRole('button', { name: 'Edit value', exact: true }).click();
  const form = details.getByRole('form', { name: 'Edit value' });
  await form.getByLabel('Value format').selectOption('json');
  await form.getByRole('textbox', { name: 'Value', exact: true }).fill('{invalid');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('Enter valid JSON.');
  const exact = '{ "n": 9007199254740993, "n": 2 }';
  await form.getByRole('textbox', { name: 'Value', exact: true }).fill(exact);
  await seedRedis(port, [['SET', 'alpha', 'server edit']]);
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(details.getByRole('alert')).toContainText('server value or expiry differs');
  await expect(form.getByRole('textbox', { name: 'Value', exact: true })).toHaveValue(exact);
  await details.getByRole('button', { name: 'Review server value and keep draft' }).click();
  await expect(details.getByLabel('TEXT value')).toHaveText('server edit');
  await form.getByRole('button', { name: 'Overwrite', exact: true }).click();
  await expect(form).toHaveCount(0);
  await details.getByRole('button', { name: 'Text', exact: true }).click();
  await expect(details.getByLabel('TEXT value')).toHaveText(exact);
});

test('asks before leaving an edit and defaults deletion confirmation to Cancel', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original'], ['RPUSH', 'items', 'first', 'second']]);
  const { page } = await cacheg.launch();
  const { keys, details } = await setup(page, port);
  await details.getByRole('button', { name: 'Edit value', exact: true }).click();
  await details.getByRole('textbox', { name: 'Value', exact: true }).fill('unsaved');
  const dialogs: string[] = [];
  const dismiss = (dialog: import('@playwright/test').Dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); };
  page.on('dialog', dismiss);
  await keys.getByRole('treeitem', { name: /^items/ }).click();
  await expect.poll(() => dialogs.length).toBe(1);
  await details.getByRole('button', { name: 'Reload value' }).click();
  await expect.poll(() => dialogs.length).toBe(2);
  await page.getByRole('button', { name: 'Close Keys', exact: true }).click();
  await expect.poll(() => dialogs.length).toBe(3);
  await keys.getByRole('button', { name: 'Disconnect' }).click();
  await expect.poll(() => dialogs.length).toBe(4);
  await page.evaluate(() => (window as unknown as { deliverEvent(event: string, payload: unknown): void })
    .deliverEvent('cacheg:event:window-closing', null));
  await expect.poll(() => dialogs.length).toBe(5);
  await expect(details.getByRole('textbox', { name: 'Value', exact: true })).toHaveValue('unsaved');
  page.off('dialog', dismiss);
  page.once('dialog', (dialog) => void dialog.accept());
  await keys.getByRole('treeitem', { name: /^items/ }).click();
  await details.getByRole('button', { name: /0 · first/ }).click();
  await details.getByRole('button', { name: 'Delete item', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete item' });
  await expect(confirmation).toContainText('list item at index 0 in key items on Edits fixture');
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await confirmation.getByRole('button', { name: 'Cancel' }).click();
  await expect(details.getByRole('button', { name: /0 · first/ })).toBeVisible();
  await details.getByRole('button', { name: 'Delete item', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(details.getByRole('button', { name: /0 · second/ })).toBeVisible();
});

test('sets and removes TTL, refreshes the size, and refuses an existing name', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original']]);
  const { page } = await cacheg.launch();
  const { keys, details } = await setup(page, port);
  await keys.getByRole('button', { name: 'New key' }).click();
  const create = keys.getByRole('form', { name: 'Create key' });
  await create.getByLabel('New key name').fill('alpha');
  await create.getByRole('textbox', { name: 'Value', exact: true }).fill('not written');
  await create.getByRole('button', { name: 'Save' }).click();
  await expect(keys.getByRole('alert')).toContainText('A key with this name already exists.');
  await create.getByLabel('New key name').fill('created');
  await create.getByRole('textbox', { name: 'Value', exact: true }).fill('hello');
  await create.getByRole('button', { name: 'Save' }).click();
  await expect(details.getByText('5 B · value')).toBeVisible();
  await details.getByRole('button', { name: 'Edit TTL' }).click();
  const ttl = details.getByRole('form', { name: 'Edit TTL' });
  await ttl.getByLabel('TTL (milliseconds)').fill('0');
  await ttl.getByRole('button', { name: 'Save' }).click();
  await expect(ttl.getByRole('alert')).toContainText('positive whole duration');
  await ttl.getByLabel('TTL (milliseconds)').fill('180000');
  await ttl.getByRole('button', { name: 'Save' }).click();
  await expect(details.getByText(/UTC$/)).toBeVisible();
  await details.getByRole('button', { name: 'Edit TTL' }).click();
  await ttl.getByLabel('Expiry').selectOption('persist');
  await ttl.getByRole('button', { name: 'Save' }).click();
  await expect(details.getByText('No expiry', { exact: true })).toBeVisible();
  await details.getByRole('button', { name: 'Delete key' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete key' });
  await expect(confirm).toContainText('key created on Edits fixture');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(keys.getByRole('treeitem', { name: /^created/ })).toHaveCount(0);
});

test('read-only profiles hide every write action', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original']]);
  const { page } = await cacheg.launch();
  const { keys, details } = await setup(page, port, true);
  await expect(details.getByLabel('TEXT value')).toHaveText('original');
  for (const name of ['Edit value', 'Edit TTL', 'Delete key', 'New key']) {
    await expect(keys.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
});
