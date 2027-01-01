import { expect, test } from '../fixtures/cacheg-test.js';
import { startRedis, seedRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';
import type { Page } from '@playwright/test';

test.describe.configure({ timeout: 45_000 });

async function connect(page: Page, port: number) {
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Create fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  await profiles.getByRole('button', { name: 'Connect', exact: true }).press('Enter');
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  await expect(keys.getByRole('treeitem', { name: /^alpha/ })).toBeVisible();
  const form = keys.getByRole('form', { name: 'Create key' });
  const begin = async (name: string, type: string) => {
    await keys.getByRole('button', { name: 'New key' }).click();
    await form.getByLabel('New key name').fill(name);
    await form.getByLabel('Value type').selectOption(type);
  };
  return { keys, form, begin, details: keys.getByRole('region', { name: 'Key details' }) };
}

test('creates each collection with several items at once and opens it', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original']]);
  const { page } = await cacheg.launch();
  const { keys, form, begin, details } = await connect(page, port);
  const save = form.getByRole('button', { name: 'Save', exact: true });
  const box = (name: string) => form.getByRole('textbox', { name, exact: true });
  for (const [type, first, second, add] of [
    ['hash', 'Field', 'Value', 'Add another field'],
    ['set', 'Member', undefined, 'Add another item'],
    ['zset', 'Member', 'Score', 'Add another item'],
    ['list', undefined, 'List item', 'Add another item'],
  ] as const) {
    await test.step(type, async () => {
      await begin(`many-${type}`, type);
      await form.getByRole('button', { name: add }).click();
      await form.getByRole('button', { name: add }).click();
      await form.getByRole('button', { name: 'Remove row 2' }).click();
      if (first) {
        await box(first).fill('same');
        await box(`${first} 2`).fill('same');
        await save.click();
        await expect(form.getByRole('alert')).toContainText('must be different');
        await form.getByLabel(`${first} 2 format`).selectOption('hex');
        await box(`${first} 2`).fill('ff 00');
      }
      if (second) {
        await box(second).fill('1');
        await box(`${second} 2`).fill('2');
      }
      await save.click();
      await expect(form).toHaveCount(0);
      await expect(details.getByText('2 items', { exact: false }).first()).toBeVisible();
      await expect(keys.getByRole('treeitem', { name: new RegExp(`^many-${type}`) })).toBeVisible();
      await details.getByRole('button', { name: 'Close details' }).click();
    });
  }
});

test('creates a stream with entries, appends to it, and offers no edit of old entries', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original']]);
  const { page } = await cacheg.launch();
  const { form, begin, details } = await connect(page, port);
  await begin('events', 'stream');
  await expect(form.getByText('This server has no JSON type.', { exact: false })).toContainText('Vector sets and time series cannot be created here.');
  await expect(form.getByLabel('Value type').locator('option[value="json"]')).toHaveCount(0);
  const box = (name: string) => form.getByRole('textbox', { name, exact: true });
  await box('Entry ID').fill('5-1');
  await box('Field').fill('kind');
  await box('Value').fill('created');
  await form.getByRole('button', { name: 'Add field', exact: true }).click();
  await box('Field 2').fill('user');
  await box('Value 2').fill('ada');
  await form.getByRole('button', { name: 'Add entry' }).click();
  await box('Field 3').fill('kind');
  await box('Value 3').fill('paid');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByRole('alert')).toContainText('Give every entry an ID');
  await box('Entry ID 2').fill('5-2');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(details.getByText('5-2', { exact: false }).first()).toBeVisible();
  await details.getByText('5-1', { exact: false }).first().click();
  for (const name of ['Edit item', 'Delete item']) await expect(details.getByRole('button', { name, exact: true })).toHaveCount(0);

  await details.getByRole('button', { name: 'Add entry' }).click();
  const entry = details.getByRole('form', { name: 'Edit value' });
  await expect(entry.getByRole('button', { name: 'Add entry' })).toHaveCount(0);
  await entry.getByRole('textbox', { name: 'Entry ID' }).fill('5-2');
  await entry.getByRole('textbox', { name: 'Field', exact: true }).fill('kind');
  await entry.getByRole('textbox', { name: 'Value', exact: true }).fill('late');
  await entry.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(details.getByRole('alert')).toContainText('greater than the last ID');
  await details.getByRole('button', { name: 'Review server value and keep draft' }).click();
  await entry.getByRole('textbox', { name: 'Entry ID' }).fill('');
  await entry.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(entry).toHaveCount(0);
  await expect(details.getByText('late', { exact: false }).first()).toBeVisible();
});

test('creates, shows, edits and filters a JSON document where the server has the type', async ({ cacheg }) => {
  const { port, close } = await startRedis({ json: true });
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'alpha', 'original']]);
  const { page } = await cacheg.launch();
  const { keys, form, begin, details } = await connect(page, port);
  await begin('doc', 'json');
  const value = form.getByRole('textbox', { name: 'Value', exact: true });
  await value.fill('{');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('Enter valid JSON.');
  await value.fill('{"id":9007199254740993}');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toHaveCount(0);
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
  await expect(details.getByLabel('JSON value', { exact: true })).toContainText('9007199254740993');
  await details.getByRole('button', { name: 'Edit value', exact: true }).click();
  await details.getByRole('textbox', { name: 'Value', exact: true }).fill('{"id":2}');
  await details.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(details.getByRole('form')).toHaveCount(0);
  await expect(details.getByLabel('JSON value', { exact: true })).toContainText('2');
  await keys.getByLabel('Type', { exact: true }).selectOption({ label: 'JSON' });
  await keys.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(keys.getByRole('treeitem', { name: /^alpha/ })).toHaveCount(0);
  await expect(keys.getByRole('treeitem', { name: /^doc/ })).toBeVisible();
});
