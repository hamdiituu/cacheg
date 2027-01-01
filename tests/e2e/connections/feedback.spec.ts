import type { Locator, Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { seedRedis, startRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';

test.describe.configure({ timeout: 35_000 });

const explorer = (page: Page) => page.getByRole('navigation', { name: 'Explorer' });
const sidebar = (page: Page, name: string) => explorer(page).getByRole('treeitem', { name, exact: true });
const details = (page: Page) => page.getByRole('region', { name: 'Key details' });
const surface = (page: Page) => page.locator('[data-group-surface]');
const keys = (page: Page) => surface(page).filter({ has: page.getByRole('heading', { name: /^Keys/ }) });
const tab = (page: Page, title: string) => page.locator('[data-tab-select]').filter({ hasText: `${title} · Feedback` });
const connected = (page: Page) => sidebar(page, 'Feedback').getByRole('button', { name: 'Disconnect', exact: true });

async function connect(page: Page, port: number) {
  await openView(page, 'Connections');
  const form = page.getByTestId('connections-view');
  await form.getByRole('button', { name: 'New Profile' }).click();
  await form.getByLabel('Name', { exact: true }).fill('Feedback');
  await form.getByLabel('Port', { exact: true }).fill(String(port));
  await form.getByRole('button', { name: 'Save Profile' }).click();
  await sidebar(page, 'Feedback').getByRole('button', { name: 'Connect', exact: true }).click();
  await sidebar(page, 'Database DB 0').getByRole('button', { name: 'Expand DB 0' }).click();
  await sidebar(page, 'Database DB 0').click();
  await expect(keys(page).getByRole('table', { name: 'Key table' })).toBeVisible();
}

async function elastic(viewport: Locator, bottom: boolean) {
  await viewport.evaluate((node, bottom) => {
    const element = node as HTMLElement;
    // Move the real viewport too, so painted rows must be in view.
    Reflect.deleteProperty(element, 'scrollTop');
    element.scrollTop = bottom ? element.scrollHeight : 0;
    Object.defineProperty(element, 'scrollTop', { configurable: true, value: bottom ? 1e9 : -32 });
    element.dispatchEvent(new Event('scroll'));
  }, bottom);
}

test('keeps rows on screen through elastic and oversized scroll in all four lists', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  const names = Array.from({ length: 90 }, (_, index) => `item-${String(index).padStart(2, '0')}`);
  await seedRedis(fixture.port, [...names.map((name) => ['SET', name, 'x']), ['RPUSH', 'rows', ...names]]);
  const { page } = await cacheg.launch();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.name));
  await connect(page, fixture.port);
  const table = keys(page).getByRole('table', { name: 'Key table' });
  await table.getByRole('button', { name: 'Name', exact: true }).click();
  const tree = explorer(page).getByRole('tree');
  const tableViewport = keys(page).locator('.keys-table-scroll');
  for (const bottom of [false, true]) {
    const name = bottom ? 'rows' : 'item-00';
    await elastic(tree, bottom);
    await expect(sidebar(page, name)).toBeInViewport();
    await elastic(tableViewport, bottom);
    await expect(table.getByRole('button', { name, exact: true })).toBeInViewport();
  }

  await keys(page).getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  const list = keys(page).getByRole('tree', { name: 'Key list' });
  for (const bottom of [false, true]) {
    await elastic(list, bottom);
    await expect(list.getByRole('treeitem', { name: bottom ? 'rows' : 'item-00', exact: true })).toBeInViewport();
  }
  // Restore the real setter before normal pointer and keyboard interaction.
  for (const viewport of [tree, tableViewport, list]) await viewport.evaluate((node) => Reflect.deleteProperty(node, 'scrollTop'));
  await list.getByRole('treeitem', { name: 'rows', exact: true }).click();
  const valueTable = details(page).getByRole('table', { name: 'Value table' });
  const valueViewport = details(page).locator('.keys-table-scroll');
  for (const bottom of [false, true]) {
    await elastic(valueViewport, bottom);
    await expect(valueTable.getByRole('button', { name: bottom ? '89' : '0', exact: true })).toBeInViewport();
  }
  await details(page).getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
  const plain = details(page).getByRole('group', { name: 'Plain value items' });
  for (const bottom of [false, true]) {
    await elastic(plain, bottom);
    await expect(plain.getByRole('button', { name: bottom ? /89 · item-89/ : /0 · item-00/ })).toBeInViewport();
  }
  expect(errors).toEqual([]);
  await expect(page.getByText('Could not display', { exact: false })).toHaveCount(0);
});

test('a failed value render stays in its tab and Reload renders a fresh read', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  await seedRedis(fixture.port, [['SET', 'alpha', 'first'], ['SET', 'beta', 'second']]);
  const { page } = await cacheg.launch();
  const loggedErrors: string[] = [];
  const uncaught: string[] = [];
  page.on('console', (entry) => { if (entry.type() === 'error') loggedErrors.push(entry.text()); });
  page.on('pageerror', (error) => uncaught.push(error.name));
  await connect(page, fixture.port);
  await sidebar(page, 'alpha').click();
  await expect(details(page).getByLabel('TEXT value')).toHaveText('first');
  await page.evaluate(() => {
    const next = window.cacheg.keys.nextValue;
    window.cacheg.keys.nextValue = async (...args) => {
      const page = await next(...args);
      window.cacheg.keys.nextValue = next;
      // The real renderer tries to decode this invalid wire value during render.
      if (page.single) page.single.bytes = '!private-wire-value!';
      return page;
    };
  });
  await sidebar(page, 'beta').click();
  await expect(surface(page).getByRole('alert')).toHaveText('Could not display this tab.');
  await expect(surface(page).getByRole('button', { name: 'Close tab' })).toBeVisible();
  await expect(connected(page)).toBeVisible();
  await tab(page, 'alpha').click();
  await expect(details(page).getByLabel('TEXT value')).toHaveText('first');
  await tab(page, 'beta').click();
  await surface(page).getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(details(page).getByLabel('TEXT value')).toHaveText('second');
  expect(uncaught).toEqual([]);
  expect(loggedErrors).toEqual(['DOMException tab']);
});

test('restores live connection, split tabs, exact names and pinning after page reload', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  const binary = Buffer.from([0x00, 0xff]);
  await seedRedis(fixture.port, [['SET', binary, 'binary key'], ['SET', 'beta', 'second']]);
  let { page } = await cacheg.launch();
  await connect(page, fixture.port);
  await page.evaluate(() => {
    const remember = window.cacheg.workspace.remember;
    window.cacheg.workspace.remember = async (state) => {
      await remember(state);
      document.documentElement.dataset.remembered = String(state.tabs.filter(({ target }) => target).length);
      document.documentElement.dataset.rememberedGroups = String(state.groups.length);
    };
  });
  const start = await page.evaluate(async () => (await window.cacheg.connections.states())[0]?.state);
  await explorer(page).getByRole('treeitem', { name: /\\x00\\xff/ }).click();
  await expect(details(page).getByLabel('TEXT value')).toHaveText('binary key');
  await page.locator('[data-tab-focused="true"] [data-tab-select]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin Tab' }).click();
  await sidebar(page, 'beta').click();
  await tab(page, 'beta').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split Right' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-remembered', '2');
  await expect(page.locator('html')).toHaveAttribute('data-remembered-groups', '2');

  await page.reload();
  await expect(connected(page)).toBeVisible();
  expect(await page.evaluate(async () => (await window.cacheg.connections.states())[0]?.state)).toEqual(start);
  await expect(details(page).getByLabel('TEXT value').filter({ hasText: 'second' })).toBeVisible();
  await expect(page.getByTestId('workspace-tab-bar')).toHaveCount(2);
  await expect(page.locator('[data-tab-pinned="true"]')).toHaveCount(1);
  await page.locator('[data-tab-pinned="true"] [data-tab-select]').click();
  await expect(details(page).getByLabel('TEXT value').filter({ hasText: 'binary key' })).toBeVisible();

  ({ page } = await cacheg.relaunch());
  await expect(page.locator('[data-tab-pinned="true"]')).toHaveCount(0);
  await expect(tab(page, 'beta')).toHaveCount(0);
  await expect(sidebar(page, 'Feedback').getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
});

test('remembers explicit view choices for new tabs and across process restart', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  await seedRedis(fixture.port, [['SET', 'alpha', '{"city":"Athens"}'], ['SET', 'beta', '{"city":"Izmir"}']]);
  let { page } = await cacheg.launch();
  await connect(page, fixture.port);
  const listView = keys(page).getByRole('group', { name: 'Keys view' });
  await expect(listView.getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
  await listView.getByRole('button', { name: 'List' }).click();
  await sidebar(page, 'alpha').click();
  const value = () => details(page).getByRole('group', { name: 'Value view' });
  await expect(value().getByRole('button', { name: 'Table' })).toHaveAttribute('aria-pressed', 'true');
  await expect(details(page).getByRole('table').getByRole('button', { name: 'city', exact: true })).toBeVisible();
  await value().getByRole('button', { name: 'Plain' }).click();
  await sidebar(page, 'beta').click();
  await expect(value().getByRole('button', { name: 'Plain' })).toHaveAttribute('aria-pressed', 'true');
  await value().getByRole('button', { name: 'Table' }).click();
  await tab(page, 'alpha').click();
  await expect(value().getByRole('button', { name: 'Plain' })).toHaveAttribute('aria-pressed', 'true');
  await value().getByRole('button', { name: 'Plain' }).click();

  ({ page } = await cacheg.relaunch());
  expect((await page.evaluate(() => window.cacheg.settings.load())).views).toEqual({ keys: 'list', values: 'plain' });
  await tab(page, 'Keys').click();
  await expect(keys(page).getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
});

test('copies exact data by keyboard and mouse and colours the selected parts', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  const long = ' leading ' + 'x'.repeat(200) + ' trailing ';
  await seedRedis(fixture.port, [
    ['SET', 'json', `[{"city":${JSON.stringify(long)},"amount":-0.500e+02,"available":false,"missing":null,"object":{ "x": ["a",1] }}]`],
    ['HSET', 'hash', ' exact field ', Buffer.from([0, 255]), 'plain', ' exact text ', 'large', JSON.stringify({ item: 'x'.repeat(70_000) })],
    ['SET', 'prefix', 'x'.repeat(70_000)],
  ]);
  const { page } = await cacheg.launch();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text: string) => { Reflect.set(window, 'copiedFixture', text); },
    } });
  });
  const copied = (text: string) => expect.poll(() => page.evaluate(() => Reflect.get(window, 'copiedFixture'))).toBe(text);
  await connect(page, fixture.port);
  const keyTable = keys(page).getByRole('table', { name: 'Key table' });
  const keyRow = keyTable.getByRole('row').filter({ has: page.getByRole('button', { name: 'json', exact: true }) });
  await keyRow.hover();
  await keyRow.getByRole('button', { name: /^Copy key name/ }).click();
  await copied('json');
  await expect(details(page)).toHaveCount(0);
  await expect(page.locator('[aria-live="polite"]').getByText('Copied', { exact: true }).first()).toBeVisible();
  await keys(page).getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  const tree = keys(page).getByRole('tree', { name: 'Key list' });
  const key = tree.getByRole('treeitem', { name: 'json', exact: true });
  await key.focus();
  await page.keyboard.press('Tab');
  await expect(tree.locator('button.copy-button[tabindex="0"]')).toBeFocused();
  await page.keyboard.press('Enter');
  await copied('json');
  await expect(details(page)).toHaveCount(0);
  await key.click();

  const valueTable = details(page).getByRole('table', { name: 'Value table' });
  const header = valueTable.getByRole('columnheader').filter({ has: page.getByRole('button', { name: 'city', exact: true }) });
  await header.hover();
  await header.getByRole('button', { name: 'Copy field name city' }).click();
  await copied('city');
  await expect(header).not.toHaveAttribute('aria-sort');
  const body = valueTable.locator('tbody tr[data-copy-active="true"]');
  const city = body.getByRole('button', { name: 'Copy value of city', exact: true });
  await body.locator('[data-table-key-index]').focus();
  await page.keyboard.press('Tab');
  await expect(city).toBeFocused();
  await page.keyboard.press('Enter');
  await copied(long);
  const item = details(page).getByRole('region', { name: 'Selected item' });
  await expect(item).toHaveCount(0);
  for (const [field, exact] of [['amount', '-0.500e+02'], ['available', 'false'], ['missing', 'null'], ['object', '{ "x": ["a",1] }']]) {
    await body.getByRole('button', { name: `Copy value of ${field}`, exact: true }).click();
    await copied(exact!);
  }
  await body.locator('[data-table-key-index]').click();
  for (const kind of ['field', 'text', 'number', 'boolean', 'null', 'json']) {
    await expect(item.locator(`[data-value-kind="${kind}"]`).first()).toBeAttached();
  }
  await expect(item.locator('[data-json-token="property"]')).toHaveText('"x"');
  await item.getByRole('region', { name: 'Value of city' }).getByRole('button', { name: 'Copy value of city' }).click();
  await copied(long);

  await sidebar(page, 'hash').click();
  const hashRow = details(page).getByRole('row').filter({ hasText: 'exact field' });
  await hashRow.hover();
  await hashRow.getByRole('button', { name: 'Copy field name' }).click();
  await copied(' exact field ');
  await hashRow.getByRole('button', { name: /Copy value of .* as hex/ }).click();
  await copied('00 ff');
  await hashRow.locator('[data-table-key-index]').click();
  await expect(item.locator('[data-value-kind="binary"]')).toHaveText('00 ff');
  await details(page).getByRole('button', { name: /^Copy key name/ }).focus();
  await page.keyboard.press('Enter');
  await copied('hash');
  await details(page).getByRole('button', { name: 'large', exact: true }).click();
  await expect(item.locator('.keys-selected-large').getByRole('textbox', { name: 'Value', exact: true })).toBeVisible();

  await sidebar(page, 'prefix').click();
  await expect(details(page).getByText(/^Showing a prefix/)).toBeVisible();
  await expect(details(page).getByRole('button', { name: 'Copy value', exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new Error('test clipboard blocked'); };
  });
  await details(page).getByRole('button', { name: /^Copy key name/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[aria-live="polite"]').getByText('Copy failed')).toBeVisible();
});

test('releases hidden value sessions and restores paging, filters, sort, selection and scroll', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  await seedRedis(fixture.port, [
    ['SET', 'other', 'standalone'],
    ['RPUSH', 'rows', ...Array.from({ length: 580 }, (_, n) => `item-${n}`)],
  ]);
  const { page } = await cacheg.launch();
  await connect(page, fixture.port);
  await page.evaluate(() => {
    const stop = window.cacheg.keys.stopValue;
    window.cacheg.keys.stopValue = async (id, token) => {
      await stop(id, token);
      Reflect.set(window, 'releasedRead', [id, token]);
    };
  });
  await sidebar(page, 'rows').click();
  const table = details(page).getByRole('table', { name: 'Value table' });
  await expect(table).toBeVisible();
  await details(page).getByRole('button', { name: 'Load more' }).click();
  await expect(details(page).getByText('512 of 580 items loaded')).toBeVisible();
  await table.getByRole('button', { name: 'Filter Index' }).click();
  await details(page).getByLabel('Comparison').selectOption('more');
  await details(page).getByLabel('Amount').fill('300');
  await details(page).getByRole('button', { name: 'Apply filter' }).click();
  await table.getByRole('button', { name: 'Index', exact: true }).click();
  const scroll = details(page).locator('.keys-table-scroll');
  await scroll.evaluate((element) => { element.scrollTop = 1000; });
  await table.getByRole('button', { name: '340', exact: true }).click();
  const previous = await scroll.evaluate((element) => element.scrollTop);
  expect(previous).toBeGreaterThan(500);
  const selected = details(page).getByRole('region', { name: 'Selected item' });
  await expect(selected).toContainText('item-340');

  await sidebar(page, 'other').click();
  await expect(details(page).getByLabel('TEXT value')).toHaveText('standalone');
  await expect(page.locator('[aria-label="rows"][data-testid="workspace-tab-content"] .keys-details')).toHaveCount(0);
  await expect.poll(() => page.evaluate(async () => {
    const released = Reflect.get(window, 'releasedRead') as [string, string] | undefined;
    if (!released) return null;
    try { await window.cacheg.keys.nextValue(...released); }
    catch (error) { return (error as { category: string }).category; }
    return 'still registered';
  })).toBe('Cancelled');

  await sidebar(page, 'rows').click();
  await expect(tab(page, 'rows')).toHaveCount(1);
  await expect(details(page).getByText('512 of 580 items loaded')).toBeVisible();
  await expect(table.getByRole('columnheader').filter({ has: page.getByRole('button', { name: 'Index', exact: true }) })).toHaveAttribute('aria-sort', 'ascending');
  await expect(details(page).getByText('211 of 512 loaded')).toBeVisible();
  await expect(selected).toContainText('item-340');
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBe(previous);
});

test('keeps a hidden draft guarded and can activate and bulk-close from a strip of 100 value tabs', async ({ cacheg }) => {
  const fixture = await startRedis();
  cacheg.onCleanup(fixture.close);
  await seedRedis(fixture.port, Array.from({ length: 100 }, (_, index) => ['SET', `key-${String(index).padStart(3, '0')}`, 'original']));
  const { page } = await cacheg.launch();
  await connect(page, fixture.port);
  await sidebar(page, 'key-000').click();
  await details(page).getByRole('button', { name: 'Edit value', exact: true }).click();
  await details(page).getByRole('textbox', { name: 'Value', exact: true }).fill('draft');
  const tree = explorer(page).getByRole('tree');
  await tree.focus();
  await tree.evaluate(async (element) => {
    const key = (key: string) => element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    for (let index = 1; index < 100; index++) {
      key('ArrowDown');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      key('Enter');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  });
  await expect(page.locator('[data-tab-kind="keys"]')).toHaveCount(101);
  await expect(tab(page, 'key-099')).toBeInViewport();
  await expect(tab(page, 'key-099')).toHaveAttribute('aria-current', 'page');
  await expect(details(page).getByLabel('TEXT value')).toHaveText('original');

  await tab(page, 'key-099').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close Others', exact: true }).click();
  const guard = page.getByRole('dialog', { name: 'Discard unsaved key changes?' });
  await guard.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.locator('[data-tab-kind="keys"]')).toHaveCount(101);
  await tab(page, 'key-000').click();
  await expect(tab(page, 'key-000')).toBeInViewport();
  await expect(details(page).getByRole('textbox', { name: 'Value', exact: true })).toHaveValue('draft');
  await tab(page, 'key-099').click();
  await tab(page, 'key-099').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close Others', exact: true }).click();
  await guard.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.locator('[data-tab-kind="keys"]')).toHaveCount(1);
  await expect(tab(page, 'key-099')).toHaveAttribute('aria-current', 'page');
});
