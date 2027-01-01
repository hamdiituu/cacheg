import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { startRedis, seedRedis } from '../helpers/redis.js';
import { loadKeysToCap, openView } from '../helpers/ui.js';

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
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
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
  await expect(details.getByLabel('Current server value')).toHaveText('server edit');
  await form.getByRole('button', { name: 'Overwrite', exact: true }).click();
  await expect(form).toHaveCount(0);
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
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
  const discard = page.getByRole('dialog', { name: 'Discard unsaved key changes?' });
  for (const [exit, attempt] of [
    ['select another key', () => keys.getByRole('treeitem', { name: /^items/ }).click()],
    ['reload the value', () => details.getByRole('button', { name: 'Reload value' }).click()],
    ['close the Keys tab', () => page.getByRole('button', { name: 'Close Keys', exact: true }).click()],
    ['disconnect', () => keys.getByRole('button', { name: 'Disconnect' }).click()],
    ['close the window', () => page.evaluate(() => (window as unknown as { deliverEvent(event: string, payload: unknown): void })
      .deliverEvent('cacheg:event:window-closing', null))],
    ['close details', () => details.getByRole('button', { name: 'Close details' }).click()],
    ['cancel editing', () => details.getByRole('button', { name: 'Cancel', exact: true }).click()],
  ] as const) {
    await test.step(exit, async () => {
      await attempt();
      await expect(discard.getByRole('button', { name: 'Keep editing' })).toBeFocused();
      await discard.getByRole('button', { name: 'Keep editing' }).click();
    });
  }
  await expect(details.getByRole('textbox', { name: 'Value', exact: true })).toHaveValue('unsaved');
  await keys.getByRole('treeitem', { name: /^items/ }).click();
  await discard.getByRole('button', { name: 'Discard changes' }).click();
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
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
  await ttl.getByLabel('Expiry').selectOption('after');
  await ttl.getByLabel('TTL amount').fill('0');
  await ttl.getByRole('button', { name: 'Save' }).click();
  await expect(ttl.getByRole('alert')).toContainText('positive duration');
  await ttl.getByLabel('TTL amount').fill('3');
  await ttl.getByLabel('TTL unit').selectOption('minutes');
  await expect(ttl.getByText('Estimated expiry', { exact: false })).toBeVisible();
  await expect(ttl.locator('time')).toContainText(/\d/);
  await ttl.getByRole('button', { name: 'Save' }).click();
  await expect(details.locator('time[datetime]')).toBeVisible();
  await details.getByRole('button', { name: 'Edit TTL' }).click();
  await expect(ttl.getByLabel('TTL amount')).not.toHaveValue('');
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
  await expect(keys.getByText('Read-only profile')).toBeVisible();
  for (const name of ['Edit value', 'Edit TTL', 'Delete key', 'New key']) {
    await expect(keys.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
});

test('opens JSON formatted, keeps untouched bytes, and requires choosing Text for broken JSON', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const original = '{\r\n "z":9007199254740993, "z": "\\u0062", "a":true\r\n} ';
  await seedRedis(port, [['SET', 'alpha', original]]);
  const { page } = await cacheg.launch();
  const { keys, details } = await setup(page, port);
  const edit = details.getByRole('button', { name: 'Edit value', exact: true });
  await edit.click();
  const form = details.getByRole('form', { name: 'Edit value' });
  const value = form.getByRole('textbox', { name: 'Value', exact: true });
  await expect(form.getByLabel('Value format')).toHaveValue('json');
  await expect(value).toHaveValue('{\n  "z": 9007199254740993,\n  "z": "\\u0062",\n  "a": true\n}');
  await expect(details.getByLabel('JSON value', { exact: true })).toHaveCount(0);
  const height = (await value.boundingBox())!.height;
  const handle = keys.getByRole('separator', { name: 'Resize key details' });
  await handle.press('ArrowUp');
  await handle.press('ArrowUp');
  await expect.poll(async () => (await value.boundingBox())!.height).toBeGreaterThan(height);
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await edit.click();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form).toHaveCount(0);
  await details.getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
  await details.getByRole('button', { name: 'Text', exact: true }).click();
  expect(await details.getByLabel('TEXT value').textContent()).toBe(original);

  await edit.click();
  await value.fill('{"z":-0.0E+02,"z":1}');
  await form.getByRole('button', { name: 'Format', exact: true }).click();
  await expect(value).toHaveValue('{\n  "z": -0.0E+02,\n  "z": 1\n}');
  await value.fill('{"broken":');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(form.getByRole('alert')).toHaveText('Enter valid JSON.');
  await form.getByLabel('Value format').selectOption('text');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(details.getByLabel('TEXT value')).toHaveText('{"broken":');
});

test('adds and filters preview columns, stops pending reads, and updates an edited row', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [
    ['SET', 'alpha', '{"rank":9007199254740993,"fixture-column-private":"current"}'],
    ['SET', 'other', '{"rank":9007199254740992}'],
    ...Array.from({ length: 120 }, (_, index) => ['SET', `sample-${index}`, '{"rank":0}']),
  ]);
  const { page } = await cacheg.launch();
  const { keys, details } = await setup(page, port);
  await details.getByRole('button', { name: 'Close details', exact: true }).click();
  await page.evaluate(() => {
    const api = window.cacheg.keys;
    const preview = api.preview;
    let count = 0;
    api.preview = (...args) => {
      const reply = preview(...args);
      document.documentElement.dataset.previewCalls = String(++count);
      if (count !== 1) return reply;
      void reply.catch(() => {});
      return new Promise((resolve, reject) => {
        document.addEventListener('release-previews', () => void reply.then(resolve, reject), { once: true });
      });
    };
  });
  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  const table = keys.getByRole('table', { name: 'Key table' });
  await expect(table.getByRole('columnheader')).toHaveCount(4);
  await keys.getByText('Columns', { exact: true }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-preview-calls', /./);
  await keys.getByRole('checkbox', { name: 'Value preview', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-preview-calls', '1');
  await expect(keys.getByRole('status').filter({ hasText: /0 of 122 loaded keys checked/ })).toBeVisible();
  await keys.getByRole('button', { name: 'Stop previews' }).click();
  await page.evaluate(() => document.dispatchEvent(new Event('release-previews')));
  await expect(keys.getByRole('status').filter({ hasText: /Preview reading paused/ })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-preview-calls', '1');
  await keys.getByRole('button', { name: 'Find JSON fields' }).click();
  await expect(keys.getByRole('status').filter({ hasText: /122 of 122 loaded keys checked/ })).toBeVisible();
  await keys.getByRole('checkbox', { name: 'rank', exact: true }).check();
  await keys.getByRole('checkbox', { name: 'fixture-column-private', exact: true }).check();
  await keys.getByText('Columns', { exact: true }).click();
  await table.getByRole('button', { name: 'Filter rank', exact: true }).click();
  await keys.getByLabel('Comparison').selectOption('more');
  await keys.getByRole('textbox', { name: 'Amount', exact: true }).fill('9007199254740992');
  await keys.getByRole('button', { name: 'Apply filter' }).click();
  await expect(keys.getByText('1 of 122 loaded', { exact: true })).toBeVisible();
  await table.getByRole('button', { name: 'alpha', exact: true }).click();
  await details.getByRole('button', { name: 'Edit value', exact: true }).click();
  await details.getByRole('textbox', { name: 'Value', exact: true }).fill('{"rank":0,"fixture-column-private":"updated"}');
  await details.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(keys.getByText('0 of 122 loaded', { exact: true })).toBeVisible();
  await keys.getByRole('button', { name: 'Clear all filters' }).click();
  await details.getByRole('button', { name: 'Close details', exact: true }).click();
  await keys.getByRole('button', { name: 'Name', exact: true }).click();
  await expect(table.getByRole('row', { name: /^alpha / })
    .getByRole('cell', { name: 'updated', exact: true })).toBeVisible();

  await keys.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(table.getByRole('columnheader', { name: /fixture-column-private/ })).toBeVisible();
  await table.getByRole('button', { name: 'rank', exact: true }).click();
  await expect(keys.getByRole('status').filter({ hasText: /122 of 122 loaded keys checked/ })).toBeVisible();
  await table.getByRole('button', { name: 'rank', exact: true }).click();
  await expect(table.getByRole('row').nth(1)).toContainText('other');

  await table.getByRole('button', { name: 'other', exact: true }).click();
  await expect(details.getByRole('button', { name: 'Edit value', exact: true })).toBeVisible();
  await seedRedis(port, [['SET', 'other', '{"rank":9007199254740994,"fixture-column-private":"reloaded"}']]);
  await details.getByRole('button', { name: 'Reload value' }).click();
  await expect(table.getByRole('row', { name: /^other / }).getByRole('cell', { name: 'reloaded', exact: true })).toBeVisible();
  await details.getByRole('button', { name: 'Delete key', exact: true }).click();
  await page.getByRole('dialog', { name: 'Delete key' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(table.getByRole('row', { name: /^other / })).toHaveCount(0);
  const workspace = await page.evaluate(() => window.cacheg.workspace.load());
  expect(JSON.stringify(workspace)).not.toContain('fixture-column-private');
});

test('filters a JSON column over 100,000 loaded Redis keys and measures renderer heap', async ({ cacheg }) => {
  test.setTimeout(48_000);
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const low = '{"bucket":9007199254740992}';
  const high = '{"bucket":9007199254740993}';
  await seedRedis(port, [['SET', 'alpha', low]]);
  for (let start = 1; start < 100_000; start += 2000) {
    await seedRedis(port, Array.from({ length: Math.min(2000, 100_000 - start) }, (_, offset) => {
      const index = start + offset;
      return ['SET', `bench-${index}`, index % 5 === 0 ? low : high];
    }));
  }
  const { page } = await cacheg.launch();
  // The cap is loaded with the real paging control. The initial SCAN order is arbitrary.
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Preview benchmark');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  await profiles.getByRole('button', { name: 'Connect', exact: true }).click();
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  await loadKeysToCap(keys);
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    const usage = await cdp.send('Runtime.getHeapUsage');
    return usage.usedSize + (usage.backingStorageSize ?? 0);
  };
  const before = await heap();
  let peak = before;
  const sample = setInterval(() => void heap().then((size) => { peak = Math.max(peak, size); }, () => {}), 150);
  try {
    await keys.getByText('Columns', { exact: true }).click();
    await keys.getByRole('checkbox', { name: 'Value preview', exact: true }).check();
    await keys.getByRole('checkbox', { name: 'bucket', exact: true }).check();
    await keys.getByText('Columns', { exact: true }).click();
    await keys.getByRole('button', { name: 'Filter bucket', exact: true }).click();
    await keys.getByLabel('Comparison').selectOption('more');
    await keys.getByRole('textbox', { name: 'Amount', exact: true }).fill('9007199254740992');
    const start = performance.now();
    await keys.getByRole('button', { name: 'Apply filter' }).click();
    await expect(keys.getByRole('status').filter({ hasText: '100,000 of 100,000 loaded keys checked' })).toBeVisible({ timeout: 25_000 });
    await expect(keys.getByText('80,000 of 100,000 loaded', { exact: true })).toBeVisible();
    const elapsed = (performance.now() - start) / 1000;
    const after = await heap();
    peak = Math.max(peak, after);
    const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);
    console.log(`Redis JSON field in Chromium: 100,000 checked, 80,000 matched in ${elapsed.toFixed(2)} s; renderer JS heap + backing storage ${mib(before)} MiB before, ${mib(peak)} MiB sampled peak, ${mib(after)} MiB after`);
  } finally {
    clearInterval(sample);
    await cdp.detach();
  }
});
