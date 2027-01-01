import type { Locator, Page } from '@playwright/test';
import type { ServerType } from '../../../src/shared/domain/index.js';
import { expect, test } from '../fixtures/cacheg-test.js';
import { seedRedis, startRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';

const keys = (page: Page) => page.getByRole('region', { name: /^Keys(?: · .+)?$/ });
const explorer = (page: Page) => page.getByRole('navigation', { name: 'Explorer' });
const row = (page: Page, name: string) => explorer(page).getByRole('treeitem', { name, exact: true });
const details = (page: Page) => page.getByRole('region', { name: 'Key details' });
const newKey = (within: Locator) => within.getByRole('button', { name: 'New key', exact: true });

async function profile(page: Page, name: string, port: number, type: ServerType = 'redis', readOnly = false) {
  await openView(page, 'Connections');
  const form = page.getByTestId('connections-view');
  await form.getByRole('button', { name: 'New Profile' }).click();
  await form.getByLabel('Server type').selectOption(type);
  await form.getByLabel('Name', { exact: true }).fill(name);
  await form.getByLabel('Port', { exact: true }).fill(String(port));
  if (readOnly) await form.getByLabel('Read-only').press('Space');
  await form.getByRole('button', { name: 'Save Profile' }).click();
  await expect(row(page, name)).toBeVisible();
}

async function expectToken(locator: Locator, token: string) {
  await expect(locator).toBeVisible();
  await expect.poll(async () => locator.evaluate((element, variable) => {
    const { style } = document.createElement('span');
    style.color = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
    return getComputedStyle(element).color === style.color;
  }, '--color-' + token)).toBe(true);
}

for (const theme of ['light', 'dark'] as const) {
  test(`shows JSON, typed cells, badges and expiry in the ${theme} palette`, async ({ cacheg }) => {
    const { port, close } = await startRedis();
    cacheg.onCleanup(close);
    const object = '{"message":"\\u0061","amount":12345678901234567890,"enabled":true,"nil":null,"empty":"","date":"2026-12-31","nested":{"name":false}}';
    await seedRedis(port, [
      ['SET', 'object', object, 'EX', '45'], ['SET', 'plain', 'raw text'],
      ['SET', 'binary', Buffer.from([0, 255])], ['LPUSH', 'collection', 'raw'],
    ]);
    const { page } = await cacheg.launch();
    await openView(page, 'Settings');
    await page.getByRole('radiogroup', { name: 'Application theme' })
      .getByRole('radio', { name: theme === 'light' ? 'Light theme' : 'Dark theme' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await profile(page, 'Colours', port);
    await row(page, 'Colours').getByRole('button', { name: 'Connect', exact: true }).click();
    await expectToken(row(page, 'Colours').locator('[data-server-kind="redis"]'), 'server-redis');
    const database = row(page, 'Database DB 0');
    await expectToken(database.locator('[data-tree-icon="database"]'), 'icon-database');
    await database.getByRole('button', { name: 'Expand DB 0' }).click();
    await database.click();
    await keys(page).getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
    const inline = keys(page).getByRole('treeitem', { name: /^object/ });
    await expectToken(inline.locator('[data-key-type="string"]'), 'type-string');
    await inline.click();
    await expect(row(page, 'object')).toHaveAttribute('aria-selected', 'true');
    await expectToken(row(page, 'object').locator('[data-key-type="string"]'), 'type-string');
    await expectToken(details(page).locator('[data-key-type="string"]'), 'type-string');
    const ttl = details(page).locator('[data-ttl-urgency="soon"]');
    await expectToken(ttl, 'data-expiring');
    await expect(ttl).toContainText('Expiring soon');

    await details(page).getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Plain' }).click();
    const source = details(page).getByLabel('JSON value', { exact: true });
    for (const [kind, token] of Object.entries({
      property: 'syntax-property', string: 'syntax-string', escape: 'syntax-escape', number: 'syntax-number',
      boolean: 'syntax-keyword', null: 'data-null', delimiter: 'syntax-delimiter', operator: 'syntax-operator',
    })) await expectToken(source.locator(`[data-json-token="${kind}"]`).first(), token);

    await details(page).getByRole('button', { name: 'Edit value', exact: true }).click();
    const form = details(page).getByRole('form', { name: 'Edit value' });
    const editor = form.getByRole('textbox', { name: 'Value', exact: true });
    await expectToken(form.locator('[data-json-token="escape"]'), 'syntax-escape');
    const original = await editor.inputValue();
    await editor.press('Home');
    await editor.evaluate((element) => (element as HTMLTextAreaElement).setSelectionRange(0, 1));
    await page.keyboard.insertText('[');
    await expect(editor).toHaveValue('[' + original.slice(1));
    await editor.press('ControlOrMeta+z');
    await expect(editor).toHaveValue(original);
    // Perform composition on the native input, including the intermediate preedit.
    const cdp = await page.context().newCDPSession(page);
    const insertAt = original.indexOf('0061') + 4;
    await editor.evaluate((element, index) => (element as HTMLTextAreaElement).setSelectionRange(index, index), insertAt);
    await cdp.send('Input.imeSetComposition', { text: '仮', selectionStart: 1, selectionEnd: 1 });
    await expect(editor).toHaveAttribute('data-coloured', 'false');
    await cdp.send('Input.insertText', { text: '漢' });
    await expect(editor).toHaveValue(original.slice(0, insertAt) + '漢' + original.slice(insertAt));
    await expect(editor).toHaveAttribute('data-coloured', 'true');
    await editor.press('ControlOrMeta+z');
    await expect(editor).toHaveValue(original);
    await cdp.detach();
    await form.getByRole('button', { name: 'Cancel', exact: true }).click();

    await details(page).getByRole('group', { name: 'Value view' }).getByRole('button', { name: 'Table' }).click();
    const valueTable = details(page).getByRole('table', { name: 'Value table' });
    for (const [kind, token] of Object.entries({
      field: 'syntax-property', text: 'syntax-string', number: 'syntax-number',
      boolean: 'syntax-keyword', null: 'data-null', date: 'syntax-constructor',
    })) await expectToken(valueTable.locator(`[data-value-kind="${kind}"]`).first(), token);
    await expect(valueTable.getByText('Empty', { exact: true })).toBeVisible();
    await expectToken(valueTable.locator('[data-value-kind="json"] [data-json-token="property"]'), 'syntax-property');

    await details(page).getByRole('button', { name: 'Close details' }).click();
    await expect(row(page, 'object')).toHaveAttribute('aria-selected', 'false');
    await keys(page).getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'Table' }).click();
    await keys(page).getByText('Columns', { exact: true }).click();
    await keys(page).getByRole('checkbox', { name: 'Value preview', exact: true }).check();
    await keys(page).getByRole('button', { name: 'Find JSON fields' }).click();
    await keys(page).getByRole('checkbox', { name: 'nil', exact: true }).check();
    await keys(page).getByText('Columns', { exact: true }).click();
    const table = keys(page).getByRole('table', { name: 'Key table' });
    const record = (name: string) => table.getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) });
    await expectToken(record('binary').locator('[data-value-kind="binary"]'), 'data-binary');
    await expectToken(record('object').locator('[data-json-token="property"]').first(), 'syntax-property');
    await expectToken(record('object').locator('[data-value-kind="null"]'), 'data-null');
    await table.getByRole('button', { name: 'plain', exact: true }).hover();
    await expect(record('plain').getByRole('cell').last()).toBeEmpty();
    await record('object').getByRole('button', { name: 'object', exact: true }).click();
    await expect(record('object')).toHaveAttribute('data-selected', 'true');
    await expectToken(record('object').locator('[data-key-type="string"]'), 'type-string');
    await expect(row(page, 'object')).toHaveAttribute('aria-selected', 'true');
    await row(page, 'plain').click();
    await expect(row(page, 'plain')).toHaveAttribute('aria-selected', 'true');
    await expect(row(page, 'object')).toHaveAttribute('aria-selected', 'false');
  });
}

test('opens, scrolls and edits a 2 MiB JSON value with bounded renderer tasks', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const rows = Array.from({ length: 2_090 }, (_, index) => `  "a${String(index).padStart(4, '0')}${'a'.repeat(991)}",\n`);
  const start = '[\n' + rows.join('') + '  "';
  const end = '"\n]';
  const bytes = 2 * 1024 ** 2;
  const value = start + 'b'.repeat(bytes - start.length - end.length) + end;
  await seedRedis(port, [['SET', 'large', value]]);
  const { page } = await cacheg.launch();
  await profile(page, 'Large fixture', port);
  await row(page, 'Large fixture').getByRole('button', { name: 'Connect', exact: true }).click();
  await row(page, 'Database DB 0').click();
  await keys(page).getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  await keys(page).getByRole('treeitem', { name: /^large/ }).click();

  const getTiming = await page.evaluateHandle(() => {
    const errors: { start: number; duration: number }[] = [];
    const observer = new PerformanceObserver((list) => {
      for (const { startTime, duration } of list.getEntries()) errors.push({ start: startTime, duration });
    });
    observer.observe({ type: 'longtask' });
    return { entries: errors, observer };
  });
  async function timed(label: string, action: () => Promise<void>) {
    const begin = await page.evaluate(() => performance.now());
    await action();
    const finish = await page.evaluate(() => new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const longest = await getTiming.evaluate(({ entries }, range) =>
      Math.max(0, ...entries.filter((entry) => entry.start >= range.begin && entry.start <= range.finish).map((entry) => entry.duration)),
    { begin, finish });
    console.log(`2 MiB JSON ${label}: ${(finish - begin).toFixed(1)} ms elapsed, ${longest ? longest.toFixed(1) + ' ms longest task' : 'no task reached 50 ms'}`);
    expect(longest, `${label} longest renderer task`).toBeLessThan(120);
  }

  const viewer = details(page).locator('.keys-large-text');
  const lines = viewer.locator('.view-line');
  await timed('open', async () => {
    await details(page).getByRole('button', { name: 'Load full value' }).click();
    await expect(viewer).toBeVisible();
  });
  await expect(details(page).getByText(/shown without colour/)).toHaveCount(0);
  await expect(details(page).getByRole('textbox', { name: 'JSON value', exact: true })).toBeAttached();
  await expect(lines.first()).toBeVisible();
  expect(await lines.count()).toBeLessThan(80);
  const first = await viewer.locator('.view-lines').textContent();
  await timed('scroll', async () => {
    await viewer.hover();
    await page.mouse.wheel(0, 1_400);
    await expect.poll(() => viewer.locator('.view-lines').textContent()).not.toBe(first);
  });
  // Only the lines in view are coloured, with the same token as short values.
  await expect.poll(() => lines.nth(5).locator('span span').last().evaluate((element) => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--color-syntax-string)';
    const colours = [...element.parentElement!.children].map((child) => getComputedStyle(child).color);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return colours.includes(expected);
  })).toBe(true);
  const editor = details(page).getByRole('textbox', { name: 'Value', exact: true });
  await timed('open editor', async () => {
    await details(page).getByRole('button', { name: 'Edit value', exact: true }).click();
    await expect(editor).toBeVisible();
  });
  await editor.focus();
  await editor.press('ArrowDown');
  for (let step = 0; step < 3; step++) await editor.press('ArrowRight');
  await editor.press('Shift+ArrowRight');
  await timed('edit', async () => {
    await page.keyboard.insertText('z');
    await expect(lines.nth(1)).toContainText('"z0000');
  });
  await editor.press('ControlOrMeta+z');
  await expect(lines.nth(1)).toContainText('"a0000');
  await getTiming.evaluate(({ observer }) => observer.disconnect());
  await getTiming.dispose();
});

test('creates from the server, database, Keys toolbar and empty state at narrow width', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const { page } = await cacheg.launch();
  await profile(page, 'Narrow profile', port);
  const server = row(page, 'Narrow profile');
  await expect(newKey(server)).toHaveCount(0);
  await server.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('separator', { name: 'Resize sidebar' }).press('Home');
  await expect(server.locator('.tree-name')).toHaveText(/Narrow profile/);
  expect((await server.locator('.tree-name').boundingBox())!.width).toBeGreaterThan(30);
  const database = row(page, 'Database DB 0');
  const form = keys(page).getByRole('form', { name: 'Create key' });
  await newKey(server).click();
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(keys(page).getByRole('status').filter({ hasText: 'Database 0 is empty' })).toBeVisible();

  async function create(name: string, value: string, kind = 'string', format = 'text') {
    await form.getByLabel('New key name').fill(name);
    await form.getByLabel('Value type').selectOption(kind);
    await expect(form.locator(`[data-key-type="${kind}"]`)).toBeVisible();
    if (format !== 'text') await form.getByLabel('Value format').selectOption(format);
    await form.getByRole('textbox', { name: kind === 'list' ? 'List item' : 'Value', exact: true }).fill(value);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(details(page)).toContainText(name);
  }

  await newKey(keys(page).locator('.keys-empty-action')).click();
  await create('team:branch:empty-created', '{"ok":true}', 'string', 'json');
  await expect(row(page, 'team:branch:')).toHaveAttribute('aria-expanded', 'true');
  await expect(row(page, 'empty-created')).toHaveAttribute('aria-selected', 'true');
  await expectToken(row(page, 'team:branch:').locator('[data-tree-icon="folder"]'), 'icon-folder');
  await expectToken(row(page, 'empty-created').locator('[data-tree-icon="key"]'), 'icon-key');

  await database.click();
  // The open key stays the only highlighted row of its database.
  await expect(database).toHaveAttribute('aria-selected', 'false');
  await page.keyboard.press('Tab');
  await expect(newKey(database)).toBeFocused();
  await page.keyboard.press('Enter');
  await create('team:branch:database-created', 'first', 'list');
  await expect(row(page, 'database-created')).toHaveAttribute('aria-selected', 'true');
  await newKey(keys(page).locator('.keys-list-actions')).click();
  await create('team:branch:toolbar-created', '00 ff', 'string', 'hex');
  await expect(details(page).getByLabel('HEX value')).toContainText('00 ff');
  await expect(row(page, 'toolbar-created')).toHaveAttribute('aria-selected', 'true');

  await newKey(server).click();
  await create('team:branch:server-created', 'text');
  await expect(row(page, 'server-created')).toHaveAttribute('aria-selected', 'true');

});

test('hides every New key entry point for a read-only empty database', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const { page } = await cacheg.launch();
  await profile(page, 'Read-only fixture', port, 'redis', true);
  const server = row(page, 'Read-only fixture');
  await server.getByRole('button', { name: 'Connect', exact: true }).click();
  const database = row(page, 'Database DB 0');
  await database.getByRole('button', { name: 'Expand DB 0' }).click();
  await expect(row(page, 'No keys found')).toBeVisible();
  await database.click();
  await expect(keys(page).getByRole('status').filter({ hasText: 'Database 0 is empty' })).toBeVisible();
  await expect(newKey(explorer(page))).toHaveCount(0);
  await expect(newKey(keys(page))).toHaveCount(0);
});

test('uses the selected Hazelcast map and asks for a destination when the server has no maps', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await profile(page, 'Map fixture', 12345, 'hazelcast');
  await page.evaluate(() => {
    const deliver = (window as unknown as { deliverEvent(event: string, payload: unknown): void }).deliverEvent;
    const server = { serverType: 'hazelcast' as const, address: '127.0.0.1:12345', version: 'fixture', mode: null, durationMs: 1 };
    window.cacheg.connections.connect = async (id) => {
      deliver('cacheg:event:connection-state', { id, state: { status: 'connected', connectedAt: Date.now(), server } });
      return server;
    };
    const maps: string[] = [];
    window.cacheg.keys.maps = async () => maps.slice();
    window.cacheg.keys.start = async () => {};
    window.cacheg.keys.stop = async () => {};
    window.cacheg.keys.next = async () => ({ keys: [], hasMore: false, capped: false, keyLimit: 100_000, byteLimit: 16_777_216 });
    window.cacheg.keys.write = async (_id, _token, input) => {
      if (input.scope?.kind !== 'hazelcast' || !input.name) throw new Error('Missing Hazelcast create destination');
      if (!maps.includes(input.scope.map)) maps.push(input.scope.map);
      document.documentElement.dataset.createdMap = input.scope.map;
      return { name: input.name };
    };
    window.cacheg.keys.startValue = async () => {};
    window.cacheg.keys.stopValue = async () => {};
    window.cacheg.keys.nextValue = async () => ({
      status: 'ready', metadata: { kind: 'String', ttl: { state: 'persistent' }, size: 4, sizeKind: 'value', exists: true },
      single: { bytes: btoa('data'), decoded: 'data', rawOnly: false, truncated: false },
      rows: [], total: null, hasMore: false, capped: false, omitted: 0, writable: true,
    });
  });
  const server = row(page, 'Map fixture');
  await server.getByRole('button', { name: 'Connect', exact: true }).click();
  await newKey(server).click();
  const destination = keys(page).getByRole('form', { name: 'New key destination' });
  await destination.getByLabel('Map name').fill('First map');
  await destination.getByRole('button', { name: 'Continue' }).click();

  async function createMapKey(name: string, map = 'First map') {
    const form = keys(page).getByRole('form', { name: 'Create key' });
    await form.getByLabel('New key name').fill(name);
    await form.getByRole('textbox', { name: 'Value', exact: true }).fill('data');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-created-map', map);
    await expect(row(page, name)).toHaveAttribute('aria-selected', 'true');
    await expect(details(page).getByLabel('TEXT value', { exact: true })).toHaveText('data');
  }

  await createMapKey('first');
  const map = row(page, 'Map First map');
  await expectToken(map.locator('[data-tree-icon="map"]'), 'icon-map');
  await newKey(map).click();
  await createMapKey('second');
  await expect(row(page, 'first')).toHaveAttribute('aria-selected', 'false');

  await keys(page).getByRole('button', { name: 'New map', exact: true }).click();
  await destination.getByLabel('Map name').fill('Second map');
  await destination.getByRole('button', { name: 'Continue' }).click();
  await createMapKey('third', 'Second map');
});
