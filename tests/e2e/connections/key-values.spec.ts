import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';
import { seedRedis, startRedis } from '../helpers/redis.js';

test.describe.configure({ timeout: 30_000 });

async function openKeys(page: Page, port: number) {
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Values fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  await profiles.getByRole('button', { name: 'Connect', exact: true }).click();
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  return keys;
}

test('opens exact JSON and binary from both key views and remembers the value table', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [
    ['SET', 'object', '{"n":900719925474099312345,"n":0.1234567890123456789,"b":"hello"}'],
    ['SET', 'array', '[{"name":"first","value":1},{"name":"second","new":2}]'],
    ['SET', 'binary', Buffer.from([0x00, 0xc3, 0x28, 0xff])],
  ]);
  const { page } = await cacheg.launch();
  const keys = await openKeys(page, port);
  await keys.getByRole('treeitem', { name: /^object/ }).click();
  const details = keys.getByRole('region', { name: 'Key details' });
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
  await expect(details.getByRole('button', { name: 'JSON', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(details.getByLabel('JSON value')).toContainText('"n": 900719925474099312345');
  await expect(details.getByLabel('JSON value')).toContainText('"n": 0.1234567890123456789');
  const resize = keys.getByRole('separator', { name: 'Resize key details' });
  await resize.press('ArrowUp');
  await expect(resize).toHaveAttribute('aria-valuenow', '68');

  const valueView = details.getByRole('group', { name: 'Value view' });
  await valueView.getByRole('button', { name: 'Table', exact: true }).click();
  const valueTable = details.getByRole('table', { name: 'Value table' });
  await expect(valueTable.getByRole('button', { name: 'n', exact: true })).toHaveCount(2);
  await expect.poll(() => page.evaluate(async () => (
    await window.cacheg.workspace.load()
  )?.tabs.find((tab) => tab.kind === 'keys')?.valueView)).toBe('table');
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'Table' }).click();
  const keyTable = keys.getByRole('table', { name: 'Key table' });
  await keyTable.getByRole('button', { name: 'array', exact: true }).click();
  await expect(valueView.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
  await expect(valueTable.getByRole('columnheader', { name: /new/ })).toBeVisible();

  await keyTable.getByRole('button', { name: 'binary', exact: true }).click();
  await expect(details.getByLabel('HEX value')).toHaveText('00000000 00 c3 28 ff');
  await expect(details.getByRole('button', { name: 'Text', exact: true })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'JSON', exact: true })).toHaveCount(0);
});

test('pages and filters a collection, opens full rows, and stops a delayed page', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const long = 'word '.repeat(130) + 'last-token';
  await seedRedis(port, [['RPUSH', 'items', long, ...Array.from({ length: 799 }, (_, index) => `item-${index + 1}`)]]);
  const { page } = await cacheg.launch();
  const keys = await openKeys(page, port);
  await keys.getByRole('treeitem', { name: /^items/ }).click();
  const details = keys.getByRole('region', { name: 'Key details' });
  await expect(details.getByText('256 of 800 items loaded', { exact: true })).toBeVisible();
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Table' }).click();
  const table = details.getByRole('table', { name: 'Value table' });
  await expect(table.locator('[data-table-key-index]').count()).resolves.toBeLessThan(40);
  await table.getByRole('button', { name: 'Filter Index' }).click();
  await details.getByLabel('Comparison').selectOption('less');
  await details.getByLabel('Amount').fill('2');
  await details.getByRole('button', { name: 'Apply filter' }).click();
  await expect(details.getByText('2 of 256 loaded', { exact: true })).toBeVisible();
  await table.getByRole('button', { name: '0', exact: true }).press('ArrowDown');
  await expect(table.getByRole('button', { name: '1', exact: true })).toBeFocused();
  await table.getByRole('button', { name: '0', exact: true }).press('Enter');
  await expect(details.getByRole('region', { name: 'Selected item' })).toContainText('last-token');
  await details.getByRole('button', { name: 'Close item' }).click();
  await details.getByRole('button', { name: 'Clear all filters' }).click();
  await table.getByRole('button', { name: 'Index', exact: true }).click();
  await table.getByRole('button', { name: 'Index', exact: true }).click();
  await expect(table.locator('[data-table-key-index]').first()).toHaveText('255');
  await details.getByRole('button', { name: 'Load more' }).click();
  await expect(details.getByText('512 of 800 items loaded', { exact: true })).toBeVisible();

  await page.evaluate(() => {
    const api = window.cacheg.keys;
    const next = api.nextValue;
    api.nextValue = async (...args) => {
      const reply = await next(...args);
      document.documentElement.dataset.valuePageHeld = 'true';
      await new Promise<void>((resolve) => document.addEventListener('release-value-page', () => resolve(), { once: true }));
      return reply;
    };
  });
  await details.getByRole('button', { name: 'Load more' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-value-page-held', 'true');
  await details.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.evaluate(() => document.dispatchEvent(new Event('release-value-page')));
  await expect(details.getByText('512 of 800 items loaded · Value read stopped.')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Load more' })).toHaveCount(0);
});

test('ignores a delayed reply after selecting another key and reports type changes and vanished keys', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'slow', 'old value'], ['SET', 'fast', 'current value']]);
  const { page } = await cacheg.launch();
  const keys = await openKeys(page, port);
  await page.evaluate(() => {
    const api = window.cacheg.keys;
    const next = api.nextValue;
    let hold = true;
    api.nextValue = async (...args) => {
      const first = hold;
      hold = false;
      const reply = await next(...args);
      if (!first) return reply;
      document.documentElement.dataset.valuePageHeld = 'true';
      await new Promise<void>((resolve) => document.addEventListener('release-value-page', () => resolve(), { once: true }));
      return reply;
    };
  });
  await keys.getByRole('treeitem', { name: /^slow/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-value-page-held', 'true');
  await keys.getByRole('treeitem', { name: /^fast/ }).click();
  const details = keys.getByRole('region', { name: 'Key details' });
  await expect(details.getByLabel('TEXT value')).toHaveText('current value');
  await page.evaluate(() => document.dispatchEvent(new Event('release-value-page')));
  await expect(details.getByLabel('TEXT value')).toHaveText('current value');
  await expect(details.getByText('old value')).toHaveCount(0);

  await seedRedis(port, [['DEL', 'fast'], ['HSET', 'fast', 'new field', 'new value']]);
  await details.getByRole('button', { name: 'Reload value' }).click();
  await expect(details.getByText('This key changed type. Reload to read the new value.')).toBeVisible();
  await details.getByRole('button', { name: 'Reload value' }).click();
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
  await expect(details.getByRole('button', { name: /new field.*new value/ })).toBeVisible();
  await seedRedis(port, [['DEL', 'fast']]);
  await details.getByRole('button', { name: 'Reload value' }).click();
  await expect(details.getByText('This key is no longer present. It may have expired or been deleted.')).toBeVisible();
});

test('previews a large string and loads the rest deliberately', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const value = 'a'.repeat(96 * 1024) + 'end-of-value';
  await seedRedis(port, [['SET', 'large', value]]);
  const { page } = await cacheg.launch();
  const keys = await openKeys(page, port);
  await keys.getByRole('treeitem', { name: /^large/ }).click();
  const details = keys.getByRole('region', { name: 'Key details' });
  const visible = details.getByLabel('TEXT value');
  await expect(details.getByText(/^Showing a prefix/)).toBeVisible();
  expect((await visible.textContent())?.length).toBe(64 * 1024);
  await details.getByRole('button', { name: 'Load full value' }).click();
  await expect(visible).toContainText('end-of-value');
  expect((await visible.textContent())?.length).toBe(value.length);
});
