import { createServer, type AddressInfo, type Socket } from 'node:net';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';

async function memcachedFixture(dump: (socket: Socket) => void, metadata: (line: string) => string = () => 'EN') {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let pending = '';
    socket.on('data', (chunk) => {
      pending += chunk.toString('ascii');
      const lines = pending.split('\r\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (line === 'version') socket.write('VERSION 1.6.47\r\n');
        else if (line === 'lru_crawler metadump all') dump(socket);
        else if (line.startsWith('mg ')) socket.write(metadata(line) + '\r\n');
        else socket.write('ERROR\r\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    endpoint: server.address() as AddressInfo,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

async function openKeys(page: Page, { address, port }: AddressInfo) {
  expect(address).toBe('127.0.0.1');
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Server type').selectOption('memcached');
  await profiles.getByLabel('Name', { exact: true }).fill('Memcached fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByLabel('Read-only').check();
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  await profiles.getByRole('button', { name: 'Connect', exact: true }).click();
  return page.getByRole('region', { name: 'Keys', exact: true });
}

function dumpLine(key: string): string {
  return `key=${encodeURIComponent(key)} exp=-1 size=3\n`;
}

test('explains a busy or refused Memcached snapshot and opens a typed binary name', async ({ cacheg }) => {
  const key = Buffer.from([0x61, 0x3a, 0x00, 0xff]).toString('base64');
  let refusal = 'BUSY currently processing crawler request';
  let metadataCommand = '';
  const fixture = await memcachedFixture(
    (socket) => { socket.write(refusal + '\r\n'); },
    (line) => {
      metadataCommand = line;
      return line === `mg ${key} b s t u` ? 'HD s3 t1783' : 'EN';
    },
  );
  try {
    const { page } = await cacheg.launch();
    const keys = await openKeys(page, fixture.endpoint);
    await expect(keys.getByText(/snapshot that may be incomplete/)).toBeVisible();
    const pattern = await keys.getByLabel('Name contains', { exact: true }).boundingBox();
    const keyInput = await keys.getByLabel('Key name', { exact: true }).boundingBox();
    const format = await keys.getByLabel('Name format', { exact: true }).boundingBox();
    expect(format?.y).toBeCloseTo(keyInput!.y, 0);
    expect(keyInput?.y).toBeCloseTo(pattern!.y, 0);
    await expect(keys.getByRole('alert')).toContainText('already running a crawler dump');
    refusal = 'ERROR metadump not allowed';
    await keys.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(keys.getByRole('alert')).toContainText('refused the key dump');
    await keys.getByLabel('Name format').selectOption('base64');
    await keys.getByLabel('Key name', { exact: true }).fill(key);
    await keys.getByRole('button', { name: 'Open key', exact: true }).click();

    const details = keys.getByRole('region', { name: 'Key details' });
    await expect(details).toContainText('3 bytes (value)');
    await expect(details.getByText('"a:\\x00\\xff"', { exact: true })).toBeVisible();
    await expect(details.getByText('29 min 43 s', { exact: true })).toBeVisible();
    expect(metadataCommand).toBe(`mg ${key} b s t u`);
  } finally {
    await fixture.close();
  }
});

test('keeps Memcached rows under the pointer until the snapshot can be grouped', async ({ cacheg }) => {
  let dump: Socket | undefined;
  const fixture = await memcachedFixture((socket) => {
    dump = socket;
    const head = dumpLine('z:000-pointed');
    socket.write(head + Array.from({ length: 255 }, (_, index) => dumpLine(`z:key-${index}`)).join(''));
  });
  try {
    const { page } = await cacheg.launch();
    const keys = await openKeys(page, fixture.endpoint);
    const list = keys.getByRole('tree', { name: 'Key list' });
    const row = list.getByRole('treeitem', { name: 'z:000-pointed', exact: true });
    await expect(keys.getByText('256 loaded · Searching for keys…', { exact: true })).toBeVisible();
    const before = (await row.boundingBox())!;
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);

    // These names would sort above the pointed-at row. Stay flat even when Load more is available.
    dump!.write(Array.from({ length: 1792 }, (_, index) => dumpLine(`a:key-${index}`)).join(''));
    await expect(keys.getByText('2,048 loaded, more available', { exact: true })).toBeVisible();
    await expect(list.locator('[role="treeitem"]:hover')).toHaveText('z:000-pointed');
    await expect(list.locator('[aria-expanded]')).toHaveCount(0);

    const load = keys.getByRole('button', { name: 'Load more', exact: true });
    await load.evaluate((button) => (button as HTMLButtonElement).click());
    dump!.write(Array.from({ length: 256 }, (_, index) => dumpLine(`a:more-${index}`)).join(''));
    await expect(keys.getByText('2,304 loaded · Searching for keys…', { exact: true })).toBeVisible();
    await expect(list.locator('[role="treeitem"]:hover')).toHaveText('z:000-pointed');
    expect((await row.boundingBox())?.y).toBeCloseTo(before.y, 0);
    await expect(list.locator('[aria-expanded]')).toHaveCount(0);

    dump!.write('END\r\n');
    await expect(keys.getByText('2,304 loaded · All keys loaded.', { exact: true })).toBeVisible();
    const group = list.getByRole('treeitem', { name: /^z:/ });
    await expect(group.getByLabel('256 loaded keys')).toBeVisible();
    await expect(list.getByRole('treeitem', { name: /^a:/ }).getByLabel('2,048 loaded keys')).toBeVisible();
    await group.click();
    await expect(list.getByRole('treeitem', { name: '000-pointed', exact: true })).toBeVisible();
  } finally {
    await fixture.close();
  }
});

test('expands a completed 100,000-key Memcached snapshot without a long task', async ({ cacheg }) => {
  async function sendSnapshot(socket: Socket) {
    for (let start = 0; start < 100_001 && !socket.destroyed; start += 2000) {
      const count = Math.min(2000, 100_001 - start);
      const chunk = Array.from({ length: count }, (_, index) => {
        const key = ((start + index) * 7919) % 100_001;
        return dumpLine(`bench:${String(key).padStart(6, '0')}${'x'.repeat(148)}`);
      }).join('');
      await new Promise<void>((resolve) => socket.write(chunk, () => resolve()));
    }
    if (!socket.destroyed) socket.write('END\r\n');
  }

  const fixture = await memcachedFixture((socket) => { void sendSnapshot(socket); });
  try {
    const { page } = await cacheg.launch();
    const keys = await openKeys(page, fixture.endpoint);
    const list = keys.getByRole('tree', { name: 'Key list' });
    const status = keys.getByRole('status').filter({ hasText: /loaded/ });
    const load = keys.getByRole('button', { name: 'Load more', exact: true });
    for (let calls = 0; calls < 52; calls++) {
      await expect(status).toContainText(/more available|List limit reached/);
      if ((await status.textContent())?.includes('List limit reached')) break;
      await load.click();
    }
    await expect(status).toContainText('100,000 loaded · List limit reached');
    const group = list.getByRole('treeitem', { name: /^bench:/ });
    await expect(group.getByLabel('100,000 loaded keys')).toBeVisible();
    const longTasks = await group.evaluate(async (element) => {
      if (!PerformanceObserver.supportedEntryTypes.includes('longtask')) {
        throw new Error('This benchmark requires Chromium Long Tasks support.');
      }
      const entries: PerformanceEntry[] = [];
      const observer = new PerformanceObserver((list) => entries.push(...list.getEntries()));
      observer.observe({ type: 'longtask' });
      const start = performance.now();
      (element as HTMLElement).click();
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const end = performance.now();
      entries.push(...observer.takeRecords());
      observer.disconnect();
      return entries.filter((task) => task.startTime + task.duration >= start && task.startTime < end)
        .map((task) => task.duration);
    });
    expect(longTasks).toEqual([]);
    await expect(group).toHaveAttribute('aria-expanded', 'true');
    expect(await list.getByRole('treeitem').count()).toBeLessThan(70);
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(list.locator('[data-key-index="100000"]')).toBeInViewport();
  } finally {
    await fixture.close();
  }
});
