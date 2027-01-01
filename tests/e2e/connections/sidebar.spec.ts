import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import type { Page } from '@playwright/test';
import type { ServerType } from '../../../src/shared/domain/index.js';
import { expect, test } from '../fixtures/cacheg-test.js';
import { seedRedis, startRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';

const explorer = (page: Page) => page.getByRole('navigation', { name: 'Explorer' });
const sidebar = (page: Page) => explorer(page).getByRole('tree');
const keys = (page: Page) => page.getByRole('region', { name: /^Keys(?: · DB \d+)?$/ });
const row = (page: Page, name: string) => sidebar(page).getByRole('treeitem', { name, exact: true });

async function profile(page: Page, name: string, port: number, kind: ServerType = 'redis', readOnly = false) {
  await openView(page, 'Connections');
  const view = page.getByTestId('connections-view');
  await view.getByRole('button', { name: 'New Profile' }).click();
  await view.getByLabel('Name', { exact: true }).fill(name);
  await view.getByLabel('Server type').selectOption(kind);
  await view.getByLabel('Port', { exact: true }).fill(String(port));
  if (readOnly) await view.getByLabel('Read-only').check();
  await view.getByRole('button', { name: 'Save Profile' }).click();
  await expect(row(page, name)).toBeVisible();
}

test.describe('sidebar', () => {
  test.describe.configure({ timeout: 42_000 });

  test('selects like MongoG, cancels cleanly, retries failures, and connects from Welcome', async ({ cacheg }) => {
    const redis = await startRedis();
    cacheg.onCleanup(redis.close);
    let mode: 'hold' | 'fail' | 'forward' = 'hold';
    let accepted = 0;
    const sockets = new Set<Socket>();
    const proxy = createServer((socket) => {
      accepted++;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      if (mode === 'hold') socket.resume();
      if (mode === 'fail') socket.destroy();
      if (mode === 'forward') {
        const upstream = connect({ host: '127.0.0.1', port: redis.port });
        upstream.on('error', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
        upstream.on('close', () => socket.destroy());
        socket.pipe(upstream).pipe(socket);
      }
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', resolve);
    });
    cacheg.onCleanup(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    });
    const address = proxy.address() as AddressInfo;
    expect(address.address).toBe('127.0.0.1');
    const { page } = await cacheg.launch();
    await profile(page, 'Retry fixture', address.port);
    await openView(page, 'Welcome');
    const connection = row(page, 'Retry fixture');
    await connection.dblclick();
    await sidebar(page).press('Enter');
    await expect(connection).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('welcome-view')).toBeVisible();

    await connection.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect.poll(() => accepted).toBe(1);
    await expect(connection).toHaveAccessibleDescription('connecting');
    await connection.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect.poll(() => sockets.size).toBe(0);
    await expect(connection).toHaveAccessibleDescription('disconnected');
    await expect(explorer(page).getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);

    mode = 'fail';
    await connection.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(explorer(page).getByRole('alert')).toBeVisible();
    mode = 'forward';
    await explorer(page).getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(connection).toHaveAccessibleDescription('connected');
    await expect(row(page, 'Database DB 0')).toBeVisible();
    await connection.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(connection).toHaveAccessibleDescription('disconnected');
    await page.getByTestId('welcome-view').getByRole('button', { name: /Retry fixture/ }).click();
    await expect(keys(page)).toBeVisible();
    await expect(connection).toHaveAccessibleDescription('connected');
  });

  test('shares a database cursor, filters loaded keys, opens and focuses value tabs, and reflects writes and expiry', async ({ cacheg }) => {
    const { port, close } = await startRedis();
    cacheg.onCleanup(close);
    await seedRedis(port, [
      ['SELECT', '2'], ['SET', 'team:alpha', 'first'], ['SET', 'team:beta', 'second'],
      ['SET', Buffer.from('team:\0\xff', 'latin1'), 'binary'],
    ]);
    const { page } = await cacheg.launch();
    await profile(page, 'Shared listing', port);
    await page.evaluate(() => {
      const api = window.cacheg.keys;
      const start = api.start;
      let calls = 0;
      api.start = (...args) => {
        document.documentElement.dataset.listStarts = String(++calls);
        return start(...args);
      };
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (text: string) => { document.documentElement.dataset.copiedName = text; },
      } });
    });
    const connection = row(page, 'Shared listing');
    await connection.getByRole('button', { name: 'Connect', exact: true }).click();
    const database = row(page, 'Database DB 2');
    await expect(database).toHaveAccessibleDescription('3 keys');
    await expect(row(page, 'Database DB 0')).toHaveAccessibleDescription('0 keys');
    const search = explorer(page).getByRole('textbox', { name: 'Search Explorer' });
    await search.fill('alpha');
    await expect(connection).toHaveCount(0);
    await expect(page.locator('html')).not.toHaveAttribute('data-list-starts');
    await search.clear();
    await database.getByRole('button', { name: 'Expand DB 2' }).click();
    await expect(row(page, 'team:')).toHaveAccessibleDescription('3 loaded keys');
    await database.click();
    await expect(keys(page).getByText('3 loaded · All keys loaded.')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-list-starts', '1');

    await search.fill('beta');
    await expect(row(page, 'beta')).toBeVisible();
    await expect(row(page, 'alpha')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-list-starts', '1');
    await search.clear();
    const pattern = keys(page).getByLabel('Pattern', { exact: true });
    await pattern.fill('beta');
    await keys(page).getByRole('button', { name: 'Search', exact: true }).click();
    await expect(keys(page).getByText('1 loaded · All keys loaded.')).toBeVisible();
    await expect(row(page, 'team:')).toHaveAccessibleDescription('3 loaded keys');
    await pattern.clear();
    await keys(page).getByRole('button', { name: 'Search', exact: true }).click();
    await expect(keys(page).getByText('3 loaded · All keys loaded.')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-list-starts', '2');
    await row(page, 'team:').click();
    await row(page, 'alpha').click();
    const details = page.getByRole('region', { name: 'Key details' });
    await expect(details.getByText('first', { exact: true })).toBeVisible();
    await row(page, 'beta').click();
    await expect(details.getByText('second', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Activate team:alpha tab/ })).toHaveCount(1);
    await expect(page.getByRole('button', { name: /Activate team:beta tab/ })).toHaveCount(1);
    await details.getByRole('button', { name: 'Edit value', exact: true }).click();
    await details.getByRole('textbox', { name: 'Value' }).fill('edited');
    await row(page, 'alpha').click();
    await expect(page.getByRole('button', { name: /Activate team:alpha tab/ })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('button', { name: /Activate team:alpha tab/ })).toHaveCount(1);
    await expect(page.getByRole('button', { name: /Activate team:beta tab/ })).toHaveCount(1);
    await page.getByRole('button', { name: /Activate team:beta tab/ }).click();
    await details.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(details.getByText('edited', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Close team:alpha', exact: true }).click();
    await page.getByRole('button', { name: /Activate team:beta tab/ }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Pin Tab', exact: true }).click();

    const binary = sidebar(page).getByRole('treeitem', { name: /\\x00\\xff/ });
    await binary.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy name' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-copied-name', '74 65 61 6d 3a 00 ff');

    await row(page, 'alpha').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    const confirm = page.getByRole('dialog', { name: 'Delete key' });
    await expect(confirm).toContainText('team:alpha');
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Unpin team:beta', exact: true })).toBeVisible();
    await expect(row(page, 'alpha')).toHaveCount(0);
    await database.click();
    await expect(keys(page).getByText('2 loaded · All keys loaded.')).toBeVisible();
    await expect(database).toHaveAccessibleDescription('2 keys');

    await database.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'New key' }).click();
    const form = keys(page).getByRole('form', { name: 'Create key' });
    await form.getByLabel('New key name').fill('team:created');
    await form.getByLabel('Value', { exact: true }).fill('from sidebar');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row(page, 'created')).toBeVisible();
    await expect(keys(page).getByText('3 loaded · All keys loaded.')).toBeVisible();
    await expect(database).toHaveAccessibleDescription('3 keys');
    await row(page, 'created').click();
    await expect(details.getByText('from sidebar', { exact: true })).toBeVisible();
    await seedRedis(port, [['SELECT', '2'], ['PEXPIRE', 'team:created', '1000']]);
    await details.getByRole('button', { name: 'Reload value' }).click();
    await expect(row(page, 'created')).toHaveCount(0);
    await expect(details.getByText(/no longer present/)).toBeVisible();
    await database.click();
    await keys(page).getByRole('button', { name: 'Table', exact: true }).click();
    await expect(keys(page).getByRole('table')).toHaveAttribute('aria-rowcount', '3');
  });

  for (const kind of ['valkey', 'memcached', 'hazelcast'] as const) {
    test(`expands ${kind} lazily and hides writes for a read-only profile`, async ({ cacheg }) => {
      const { page } = await cacheg.launch();
      await profile(page, 'Read only', 12345, kind, true);
      await page.evaluate((serverType) => {
        const deliver = (window as unknown as { deliverEvent(event: string, payload: unknown): void }).deliverEvent;
        const server = { serverType, address: '127.0.0.1:12345', version: 'fixture', mode: null, durationMs: 1 };
        window.cacheg.connections.connect = async (id) => {
          deliver('cacheg:event:connection-state', { id, state: { status: 'connected', connectedAt: Date.now(), server } });
          return server;
        };
        window.cacheg.keys.maps = async () => ['Fixture map'];
        window.cacheg.keys.databases = async () => null;
        window.cacheg.keys.start = async (_id, _request, { scope }) => { document.documentElement.dataset.scope = JSON.stringify(scope); };
        window.cacheg.keys.next = async () => ({
          keys: [{ bytes: btoa('fixture:name'), ...(serverType === 'hazelcast' ? { label: 'fixture:name', keyType: 'String' } : {}) }],
          hasMore: false, capped: false, keyLimit: 100_000, byteLimit: 16_777_216,
        });
      }, kind);
      const server = row(page, 'Read only');
      await server.getByRole('button', { name: 'Connect', exact: true }).click();
      await expect(server.getByRole('button', { name: 'New key', exact: true })).toHaveCount(0);
      if (kind !== 'memcached') {
        const label = kind === 'hazelcast' ? 'Fixture map' : 'DB 0';
        const scope = row(page, kind === 'hazelcast' ? `Map ${label}` : `Database ${label}`);
        await expect(scope).toBeVisible();
        await expect(scope.getByRole('button', { name: 'New key', exact: true })).toHaveCount(0);
        await expect(page.locator('html')).not.toHaveAttribute('data-scope');
        await scope.getByRole('button', { name: `Expand ${label}` }).click();
        await scope.click({ button: 'right' });
        await expect(page.getByRole('menuitem', { name: 'New key' })).toHaveCount(0);
        await page.keyboard.press('Escape');
      } else {
        await expect(row(page, 'Memcached snapshot may be incomplete.')).toBeVisible();
      }
      if (kind !== 'hazelcast') await row(page, 'fixture:').click();
      const key = row(page, kind === 'hazelcast' ? 'fixture:name' : 'name');
      await key.click({ button: 'right' });
      await expect(page.getByRole('menuitem', { name: 'Copy name' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Delete…' })).toHaveCount(0);
    });
  }

  test('cancels sidebar-only pages on collapse and disconnect', async ({ cacheg }) => {
    const { port, close } = await startRedis();
    cacheg.onCleanup(close);
    await seedRedis(port, [['SET', 'one:name', 'value']]);
    const { page } = await cacheg.launch();
    await profile(page, 'Cancel listing', port);
    await page.evaluate(() => {
      const api = window.cacheg.keys;
      const next = api.next;
      const stop = api.stop;
      let pages = 0;
      api.next = (...args) => {
        document.documentElement.dataset.nextPage = String(++pages);
        const reply = next(...args);
        void reply.catch(() => {});
        return new Promise((resolve, reject) => document.addEventListener('release-page', () => {
          void reply.then(resolve, reject);
        }, { once: true }));
      };
      api.stop = (...args) => {
        document.documentElement.dataset.stopped = String(Number(document.documentElement.dataset.stopped ?? 0) + 1);
        return stop(...args);
      };
    });
    const connection = row(page, 'Cancel listing');
    await connection.getByRole('button', { name: 'Connect', exact: true }).click();
    const scope = row(page, 'Database DB 0');
    await scope.getByRole('button', { name: 'Expand DB 0' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-next-page', '1');
    await scope.getByRole('button', { name: 'Collapse DB 0' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-stopped', '1');
    await scope.getByRole('button', { name: 'Expand DB 0' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-next-page', '2');
    await connection.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-stopped', '2');
    await page.evaluate(() => document.dispatchEvent(new Event('release-page')));
    await expect(scope).toHaveCount(0);
    await expect(row(page, 'one:')).toHaveCount(0);
  });

  test('virtualizes a capped listing from a million-key database and navigates offscreen', async ({ cacheg }) => {
    const { port, close } = await startRedis();
    cacheg.onCleanup(close);
    const seedStart = performance.now();
    for (let batch = 0; batch < 20; batch++) {
      await seedRedis(port, [['EVAL', "for i=tonumber(ARGV[1]),tonumber(ARGV[2]) do redis.call('SET','bench:'..string.format('%07d',i),'x') end return 1",
        '0', String(batch * 50_000), String(batch * 50_000 + 49_999)]]);
    }
    const seedMs = performance.now() - seedStart;
    const { page } = await cacheg.launch();
    await profile(page, 'Million keys', port);
    await row(page, 'Million keys').getByRole('button', { name: 'Connect', exact: true }).click();
    const scope = row(page, 'Database DB 0');
    await expect(scope).toHaveAccessibleDescription('1,000,000 keys');
    const listingStart = performance.now();
    await scope.getByRole('button', { name: 'Expand DB 0' }).click();
    const more = row(page, 'Load more');
    await expect(more).toBeVisible();
    const parts = await sidebar(page).evaluate((tree) => new Promise<number>((resolve, reject) => {
      let pages = 0;
      const done = (error?: Error) => {
        observer.disconnect();
        window.clearTimeout(timer);
        if (error) reject(error);
        else resolve(pages);
      };
      const check = () => {
        if (tree.querySelector('[aria-label="Key listing limit reached"]')) return done();
        const button = tree.querySelector<HTMLElement>('[aria-label="Load more"]');
        if (!button) return;
        if (++pages > 52) return done(new Error('Sidebar listing exceeded the page limit.'));
        button.click();
      };
      const observer = new MutationObserver(check);
      const timer = window.setTimeout(() => done(new Error('Sidebar listing did not reach the cap.')), 26_000);
      observer.observe(tree, { subtree: true, attributes: true, childList: true });
      check();
    }));
    const loadMs = performance.now() - listingStart;
    const prefix = row(page, 'bench:');
    await expect(prefix).toHaveAccessibleDescription('100,000 loaded keys');
    await prefix.click();
    const tree = sidebar(page);
    const active = tree.locator('[data-tree-active=true]');
    await tree.press('ArrowRight');
    await expect(active).toHaveAttribute('aria-posinset', '1');
    await expect(active).toHaveAttribute('aria-setsize', '100000');
    await tree.press('End');
    await expect(active).toHaveAccessibleName('No saved items');
    await tree.press('ArrowLeft');
    await expect(active).toHaveAccessibleName('Saved for workspace');
    await tree.press('ArrowUp');
    await tree.press('ArrowUp');
    await expect(active).toHaveAttribute('aria-posinset', '100000');
    await expect(active).toBeInViewport();
    const rendered = await tree.getByRole('treeitem').count();
    expect(rendered).toBeLessThan(65);
    await tree.press('ArrowLeft');
    await expect(active).toHaveAccessibleName('bench:');
    await tree.press('Home');
    await expect(active).toHaveAccessibleName('Million keys');
    const query = explorer(page).getByRole('textbox', { name: 'Search Explorer' });
    const searchStart = performance.now();
    await query.fill('bench:000');
    await expect(prefix).toBeVisible();
    await expect(prefix).not.toHaveAccessibleDescription('100,000 loaded keys');
    console.log(`Sidebar million-key fixture: seed ${Math.round(seedMs)} ms, list cap ${Math.round(loadMs)} ms, ${parts} Load more actions, ${rendered} rendered rows, search ${Math.round(performance.now() - searchStart)} ms`);
  });
});
