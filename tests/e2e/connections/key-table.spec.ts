import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';
import { seedRedis, startRedis } from '../helpers/redis.js';

test('remembers the Keys table, filters escaped names and reads missing details for a size sort', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const binary = Buffer.from('!prefix:\0\xff', 'latin1');
  await seedRedis(port, [
    ['SET', binary, 'value', 'EX', '120'],
    ...Array.from({ length: 160 }, (_, n) => ['SET', `key:${n}`, 'x']),
  ]);
  const { page } = await cacheg.launch();
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Table fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  await profiles.getByRole('button', { name: 'Connect', exact: true }).click();
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await expect(keys.getByText('161 loaded · All keys loaded.')).toBeVisible();

  await page.evaluate(() => {
    const api = window.cacheg.keys;
    const { start, inspect } = api;
    let requests = 0;
    let listings = 0;
    api.start = (...args) => { listings++; return start(...args); };
    api.inspect = (...args) => {
      requests++;
      const reply = inspect(...args);
      if (requests > 1) return reply;
      return new Promise((resolve, reject) => {
        reply.catch(reject);
        document.addEventListener('cacheg-release-table-metadata', () => { void reply.then(resolve, reject); }, { once: true });
      });
    };
    document.addEventListener('cacheg-read-table-counts', () => {
      document.documentElement.dataset.tableCounts = `${listings}:${requests}`;
    });
  });

  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  const table = keys.getByRole('table', { name: 'Key table' });
  await expect(table).toBeVisible();
  await expect(keys.getByText(/Filters and sort apply to loaded keys only/)).toBeVisible();
  const count = async () => page.evaluate(() => {
    document.dispatchEvent(new Event('cacheg-read-table-counts'));
    return document.documentElement.dataset.tableCounts;
  });
  await expect.poll(count).toBe('0:1');

  await table.getByRole('button', { name: 'Filter Name', exact: true }).press('Enter');
  const filterInput = keys.getByRole('textbox', { name: 'Name contains' });
  await expect(filterInput).toBeFocused();
  await filterInput.fill('\\xff');
  await filterInput.press('Enter');
  await expect(keys.getByText('1 of 161 loaded', { exact: true })).toBeVisible();
  await expect(table.getByRole('button', { name: 'Filter Name (active)' })).toBeFocused();
  expect(await count()).toBe('0:1');
  await keys.getByRole('button', { name: 'Clear all filters', exact: true }).click();

  const names = table.locator('[data-table-key-index]');
  const before = (await names.allTextContents()).slice(0, 12);
  await table.getByRole('button', { name: 'Size', exact: true }).click();
  expect((await names.allTextContents()).slice(0, 12)).toEqual(before);
  await page.evaluate(() => document.dispatchEvent(new Event('cacheg-release-table-metadata')));
  await expect(table.getByText(/^\d+ B$/).first()).toBeVisible();
  await expect(keys.getByText(/pending|Reading details/)).toHaveCount(0);
  expect(Number((await count())?.split(':')[1])).toBeGreaterThan(1);

  const afterSweep = await count();
  await keys.getByRole('button', { name: 'Clear sort', exact: true }).click();
  await table.getByRole('button', { name: 'Filter Name', exact: true }).click();
  await keys.getByRole('textbox', { name: 'Name contains' }).fill('\\xff');
  await keys.getByRole('button', { name: 'Apply filter', exact: true }).click();
  await expect(keys.getByText('1 of 161 loaded', { exact: true })).toBeVisible();
  await expect(names.first()).toHaveText('"!prefix:\\x00\\xff"');
  expect(await count()).toBe(afterSweep);
  const resize = table.getByRole('separator', { name: 'Resize Name column' });
  await resize.press('ArrowRight');
  await expect(resize).toHaveAttribute('aria-valuenow', '416');

  await names.first().press('Enter');
  const details = keys.getByRole('region', { name: 'Key details' });
  await details.getByText('Exact bytes (Base64)').click();
  await expect(details.getByRole('textbox')).toHaveValue(binary.toString('base64'));
  await keys.getByRole('button', { name: 'List', exact: true }).click();
  await expect(details).toBeVisible();
  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(table).toBeVisible();
  expect((await count())?.split(':')[0]).toBe('0');
  await expect(keys.getByText('1 of 161 loaded', { exact: true })).toBeVisible();
  await keys.getByRole('button', { name: 'Clear all filters' }).click();
  await expect(table).toHaveAttribute('aria-rowcount', '162');
  await expect.poll(async () => page.evaluate(async () => (
    await window.cacheg.workspace.load()
  )?.tabs.find((tab) => tab.kind === 'keys')?.keyView)).toBe('table');

  const restarted = await cacheg.relaunch();
  const restored = restarted.page.getByRole('region', { name: 'Keys', exact: true });
  await expect(restored.getByRole('button', { name: 'Table', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await restored.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(restored.getByRole('table', { name: 'Key table' })).toBeVisible();
});
