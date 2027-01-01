import { createServer, type AddressInfo, type Socket } from 'node:net';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { loadKeysToCap, openView } from '../helpers/ui.js';
import { memcachedCommand, startMemcached } from '../helpers/memcached.js';


const fixtureServerTime = 1_900_000_000;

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
        else if (line === 'stats') socket.write(`STAT time ${fixtureServerTime}\r\nEND\r\n`);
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

function dumpLine(key: string, size = 3): string {
  return `key=${encodeURIComponent(key)} exp=-1 size=${size}\n`;
}

test('explains a busy or refused Memcached snapshot and opens a typed binary name', async ({ cacheg }) => {
  const key = Buffer.from([0x61, 0x3a, 0x00, 0xff]).toString('base64');
  let refusal = 'BUSY currently processing crawler request';
  const metaCommands: string[] = [];
  const value = 'value'.repeat(725) + 'end';
  const fixture = await memcachedFixture(
    (socket) => { socket.write(refusal + '\r\n'); },
    (line) => {
      metaCommands.push(line);
      if (line === `mg ${key} b s t f u`) return 'HD s3628 t1783 f9007199254740993';
      if (line === `mg ${key} b v t f c u`) return `VA 3628 t1783 f9007199254740993 c13\r\n${value}`;
      return 'EN';
    },
  );
  cacheg.onCleanup(fixture.close);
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
  await expect(details).toContainText('3.5 KiB (3,628 bytes) · value');
  await expect(details.getByText('"a:\\x00\\xff"', { exact: true })).toBeVisible();
  const expiry = details.locator('time');
  await expect(expiry).toHaveAttribute('datetime', new Date((fixtureServerTime + 1783) * 1000).toISOString());
  const local = await expiry.evaluate((time: HTMLTimeElement) => new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium', timeStyle: 'long',
  }).format(new Date(time.dateTime)));
  await expect(expiry).toHaveText(local);
  await expect(details.getByLabel('TEXT value')).toHaveText(value);
  await expect(details.getByText('9007199254740993', { exact: true })).toBeVisible();
  await expect(details.getByText(/flags may indicate compression or serialization/)).toBeVisible();
  expect(metaCommands).toEqual([`mg ${key} b s t f u`, `mg ${key} b v t f c u`]);
});

test('groups Memcached at the first pause and anchors the viewport during a later load', async ({ cacheg }) => {
  let dump: Socket | undefined;
  const fixture = await memcachedFixture((socket) => {
    dump = socket;
    socket.write(Array.from({ length: 256 }, (_, i) => dumpLine(`z:deep:key-${String(i).padStart(4, '0')}`, i === 0 ? 3628 : 3)).join(''));
  });
  cacheg.onCleanup(fixture.close);
  const { page } = await cacheg.launch();
  const keys = await openKeys(page, fixture.endpoint);
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  const list = keys.getByRole('tree', { name: 'Key list' });
  const pointed = list.getByRole('treeitem', { name: 'z:deep:key-0000', exact: true });
  await expect(keys.getByText('256 loaded · Searching for keys…', { exact: true })).toBeVisible();
  const before = (await pointed.boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);

  dump!.write(Array.from({ length: 256 }, (_, i) => dumpLine(`a:early-${i}`)).join(''));
  await expect(keys.getByText('512 loaded · Searching for keys…', { exact: true })).toBeVisible();
  await expect(list.locator('[role="treeitem"]:hover .keys-row-name')).toHaveText('z:deep:key-0000');
  await expect(list.locator('[aria-expanded]')).toHaveCount(0);

  dump!.write(Array.from({ length: 1536 }, (_, i) => dumpLine(`a:key-${i}`)).join(''));
  await expect(keys.getByText('2,048 loaded, more available', { exact: true })).toBeVisible();
  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  await keys.getByRole('button', { name: 'Filter Name', exact: true }).click();
  await keys.getByRole('form', { name: 'Filter Name' }).getByRole('textbox').fill('z:deep:alpha-');
  await keys.getByRole('button', { name: 'Apply filter', exact: true }).click();
  await expect(keys.getByText('0 of 2,048 loaded', { exact: true })).toBeVisible();
  await expect(keys.getByText(/No matches in the loaded keys.*More keys are available/)).toBeVisible();
  await expect(keys.getByRole('button', { name: 'Load more keys', exact: true })).toBeEnabled();
  await keys.getByRole('button', { name: 'List', exact: true }).click();
  await expect(list.getByRole('treeitem', { name: /^a:/ }).getByLabel('1,792 loaded keys')).toBeVisible();
  const compact = list.getByRole('treeitem', { name: /^z:deep:/ });
  await expect(compact.getByLabel('256 loaded keys')).toBeVisible();
  await compact.click();

  const anchor = list.getByRole('treeitem', { name: 'key-0040', exact: true });
  await list.evaluate((element) => { element.scrollTop = 42 * 28 + 5; });
  await expect(anchor).toBeInViewport({ ratio: 0.7 });
  const oldY = (await anchor.boundingBox())!.y;
  const load = keys.getByRole('button', { name: 'Load more', exact: true });
  await load.evaluate((button) => (button as HTMLButtonElement).click());
  await expect(keys.getByText('2,048 loaded · Searching for keys…', { exact: true })).toBeVisible();
  await expect(anchor).toBeInViewport({ ratio: 0.7 });

  // The new sibling splits the compact path, and the leaves insert above the anchor.
  dump!.write(dumpLine('z:another:item') +
    Array.from({ length: 255 }, (_, i) => dumpLine(`z:deep:alpha-${i}`)).join(''));
  await expect(keys.getByText('2,304 loaded · Searching for keys…', { exact: true })).toBeVisible();
  await expect(anchor).toBeInViewport({ ratio: 0.7 });
  expect((await anchor.boundingBox())!.y).toBeCloseTo(oldY, 0);
  await keys.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(keys.getByText('2,304 loaded · Listing stopped.', { exact: true })).toBeVisible();
  await expect(anchor).toBeInViewport({ ratio: 0.7 });

  await list.evaluate((element) => { element.scrollTop = 0; });
  const group = list.getByRole('treeitem', { name: /^z:/ });
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await expect(group.getByLabel('512 loaded keys')).toBeVisible();
  const child = list.getByRole('treeitem', { name: /^deep:/ });
  await expect(child).toHaveAttribute('aria-expanded', 'true');
  await expect(child.getByLabel('511 loaded keys')).toBeVisible();

  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  const table = keys.getByRole('table', { name: 'Key table' });
  await expect(keys.getByText('255 of 2,304 loaded', { exact: true })).toBeVisible();
  await expect(table.getByRole('button', { name: 'Filter Name (active)' })).toBeVisible();
  await keys.getByRole('button', { name: 'Clear all filters', exact: true }).click();
  const rowInTable = table.getByRole('row').filter({ hasText: 'z:deep:key-0000' });
  await expect(rowInTable.getByRole('cell', { name: 'No expiry', exact: true })).toBeVisible();
  await expect(rowInTable.getByRole('cell', { name: '3.5 KiB', exact: true })).toBeVisible();
  await expect(table.getByRole('row').filter({ hasText: 'z:deep:key-0001' })
    .getByRole('cell', { name: '3 B', exact: true })).toBeVisible();
  await expect(table).toHaveAttribute('aria-rowcount', '2305');
});

for (const ending of ['Stop', 'error', 'end'] as const) {
  test(`groups keys when the first Memcached load reaches ${ending}`, async ({ cacheg }) => {
    let dump: Socket | undefined;
    const fixture = await memcachedFixture((socket) => {
      dump = socket;
      socket.write(Array.from({ length: 256 }, (_, index) => dumpLine(`partial:${index}`)).join(''));
    });
    cacheg.onCleanup(fixture.close);
    const { page } = await cacheg.launch();
    const keys = await openKeys(page, fixture.endpoint);
    await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
    const list = keys.getByRole('tree', { name: 'Key list' });
    await expect(keys.getByText('256 loaded · Searching for keys…', { exact: true })).toBeVisible();
    if (ending === 'Stop') {
      await keys.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(keys.getByText(/Listing stopped/)).toBeVisible();
    } else if (ending === 'error') {
      dump!.write('ERROR metadump not allowed\r\n');
      await expect(keys.getByRole('alert')).toContainText('refused the key dump');
    } else {
      dump!.write('END\r\n');
      await expect(keys.getByText(/All keys loaded/)).toBeVisible();
    }
    await expect(list.getByRole('treeitem', { name: /^partial:/ }).getByLabel('256 loaded keys')).toBeVisible();
    await expect(keys.getByRole('button', { name: 'Stop', exact: true })).toBeDisabled();
  });
}

test('expands a completed 100,000-key Memcached snapshot with virtual rows', async ({ cacheg }) => {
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
  cacheg.onCleanup(fixture.close);
  const { page } = await cacheg.launch();
  const keys = await openKeys(page, fixture.endpoint);
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  const list = keys.getByRole('tree', { name: 'Key list' });
  const status = keys.getByRole('status').filter({ hasText: /loaded/ });
  await loadKeysToCap(keys);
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
  const slowest = Math.max(0, ...longTasks);
  console.log(`100,000-key Memcached group expansion: ${slowest ? `${slowest.toFixed(1)} ms longest task` : 'no task of 50 ms or longer'}`);
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  expect(await list.getByRole('treeitem').count()).toBeLessThan(70);
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(list.locator('[data-key-index="100000"]')).toBeInViewport();
});

test('measures Memcached table filters at the cap of a million keys', async ({ cacheg }) => {
  test.setTimeout(48_000);
  const fixture = await startMemcached();
  cacheg.onCleanup(fixture.close);
  for (let start = 0; start < 1_000_000; start += 4000) {
    const commands = Array.from({ length: 4000 }, (_, offset) => {
      const index = start + offset;
      const value = index % 3 === 0 ? 'x'.repeat(160) : 'x';
      return `set bench:${index} 0 ${index % 2 ? 0 : 3600} ${value.length} noreply\r\n${value}\r\n`;
    }).join('');
    const response = await memcachedCommand(fixture.endpoint.port, commands + 'version\r\n', /VERSION [^\r]+\r\n$/);
    expect(response).toMatch(/^VERSION [^\r]+\r\n$/);
  }
  const stats = await memcachedCommand(fixture.endpoint.port, 'stats\r\n', /END\r\n$/);
  expect(stats).toContain('STAT curr_items 1000000\r\n');
  expect(stats).toContain('STAT evictions 0\r\n');
  const { page } = await cacheg.launch();
  page.setDefaultTimeout(6000);
  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    const usage = await cdp.send('Runtime.getHeapUsage');
    return usage.usedSize + (usage.backingStorageSize ?? 0);
  };
  const baseline = await heap();
  let peak = baseline;
  const keys = await openKeys(page, fixture.endpoint);
  const status = keys.getByRole('status').filter({ hasText: /loaded/ });
  await loadKeysToCap(keys);
  await expect(status).toContainText('100,000 loaded · List limit reached');
  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  const table = keys.getByRole('table', { name: 'Key table' });
  await expect(table).toHaveAttribute('aria-rowcount', '100001');
  const trace: Array<{ name: string; pid: number; tid: number; ts: number; dur?: number }> = [];
  cdp.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      if (event.name === 'RunTask' || event.name === 'ThreadControllerImpl::RunTask'
        || event.name === 'ThreadControllerImpl::DoWork' || event.name?.startsWith('memcached-filters-')) {
        trace.push({ name: event.name, pid: Number(event.pid), tid: Number(event.tid), ts: Number(event.ts), dur: Number(event.dur) });
      }
    }
  });
  await cdp.send('Tracing.start', { categories: 'toplevel,devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing' });
  await page.evaluate(() => performance.mark('memcached-filters-start'));
  await table.getByRole('button', { name: 'Filter Type', exact: true }).click();
  await keys.getByLabel('Type is').selectOption('item');
  await keys.getByRole('button', { name: 'Apply filter' }).click();
  await table.getByRole('button', { name: 'Filter Remaining time', exact: true }).click();
  await keys.getByLabel('Amount', { exact: true }).fill('2');
  await keys.getByLabel('Unit', { exact: true }).selectOption('h');
  await keys.getByRole('button', { name: 'Apply filter' }).click();
  await table.getByRole('button', { name: 'Filter Size', exact: true }).click();
  await keys.getByRole('form', { name: 'Filter Size' }).getByLabel('Size', { exact: true }).selectOption('more');
  await keys.getByLabel('Amount', { exact: true }).fill('110');
  await keys.getByRole('button', { name: 'Apply filter' }).click();
  const count = keys.getByRole('status').filter({ hasText: /of 100,000 loaded/ });
  await expect(count).toHaveText(/^[1-9][\d,]* of 100,000 loaded$/);
  const elapsed = await page.evaluate(() => {
    performance.mark('memcached-filters-end');
    return performance.measure('memcached-filters', 'memcached-filters-start', 'memcached-filters-end').duration;
  });
  const complete = new Promise<void>((resolve) => cdp.once('Tracing.tracingComplete', () => resolve()));
  await cdp.send('Tracing.end');
  await complete;
  const start = trace.find((event) => event.name === 'memcached-filters-start')!;
  const end = trace.find((event) => event.name === 'memcached-filters-end')!;
  const tasks = trace.filter((event) => event.pid === start.pid && event.tid === start.tid
    && event.dur && event.dur > 0 && event.ts + event.dur >= start.ts && event.ts <= end.ts);
  expect(tasks.length).toBeGreaterThan(0);
  const longest = Math.max(...tasks.map((event) => event.dur!)) / 1000;
  peak = Math.max(peak, await heap());
  expect(await table.locator('[data-table-key-index]').count()).toBeLessThan(70);
  console.log(`Memcached real-server table filters: ${await count.textContent()}; ${(elapsed / 1000).toFixed(2)} s total, longest renderer task ${longest.toFixed(1)} ms; sampled heap + backing storage ${(peak / 1024 ** 2).toFixed(1)} MiB`);
});
