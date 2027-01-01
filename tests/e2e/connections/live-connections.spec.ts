import { expect, test } from '../fixtures/cacheg-test.js';
import { loadKeysToCap, openView } from '../helpers/ui.js';
import { seedRedis, startRedis } from '../helpers/redis.js';

test('switches among four connection forms and preserves a manually edited port', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await openView(page, 'Connections');
  const view = page.getByTestId('connections-view');
  await view.getByRole('button', { name: 'New Profile' }).click();
  const type = view.getByLabel('Server type');
  const name = view.getByLabel('Name', { exact: true });
  const port = view.getByLabel('Port', { exact: true });
  const password = view.getByLabel('Password', { exact: true });
  await name.fill('Switched profile');
  await view.getByLabel('Colour', { exact: true }).fill('#123456');
  await view.getByLabel('Read-only').check();
  await expect(port).toHaveValue('6379');
  await expect(password).toBeVisible();
  await view.getByLabel('TLS', { exact: true }).check();
  await expect(view.getByLabel('CA file path (optional)')).toBeVisible();
  await expect(view.getByLabel('Do not verify certificate (unsafe)')).toBeVisible();
  await password.fill('a-draft-password');
  await type.selectOption('memcached');
  await expect(port).toHaveValue('11211');
  await expect(password).toHaveCount(0);
  await expect(view.getByLabel('Database number')).toHaveCount(0);
  await type.selectOption('hazelcast');
  await expect(port).toHaveValue('5701');
  await expect(view.getByLabel('Member host')).toBeVisible();
  await expect(view.getByLabel('Cluster name')).toHaveValue('dev');
  await port.fill('5709');
  await type.selectOption('valkey');
  await expect(port).toHaveValue('5709');
  await expect(password).toHaveValue('');
  await expect(view.getByLabel('Cluster name')).toHaveCount(0);
  await expect(view.getByLabel('Database number')).toHaveValue('0');
  await expect(view.getByLabel('Read-only')).toBeChecked();
  await expect(name).toHaveValue('Switched profile');
  await view.getByLabel('Host', { exact: true }).fill('very-long-hostname-for-a-cache-service.example.test');
  await view.getByRole('button', { name: 'Save Profile' }).click();
  const row = view.getByRole('button', { name: 'Switched profile', exact: true });
  await expect(row).toContainText('Valkey');
  const sidebar = page.getByRole('treeitem', { name: 'Switched profile', exact: true });
  await expect(sidebar).toContainText('Valkey');

  await view.getByRole('button', { name: 'New Profile' }).click();
  await name.fill('Other profile');
  await view.getByRole('button', { name: 'Save Profile' }).click();
  await row.click();

  const id = await page.evaluate(async () => (await window.cacheg.connections.listProfiles())
    .find((profile) => profile.name === 'Switched profile')?.id);
  expect(id).toBeTruthy();
  const states = [
    { status: 'disconnected' },
    { status: 'connecting' },
    { status: 'connected', connectedAt: 1, server: { serverType: 'valkey', address: 'localhost:5709', version: '9.0.0', durationMs: 1 } },
    { status: 'error', durationMs: 1, error: { category: 'Unreachable', message: 'Could not reach the server.' } },
    { status: 'disconnected', idleSeconds: 300 },
  ];
  for (const state of states) {
    await page.evaluate((payload) => (window as unknown as { deliverEvent(event: string, value: unknown): void })
      .deliverEvent('cacheg:event:connection-state', payload), { id, state });
    const status = row.locator('.profile-status');
    await expect(status).toHaveText(`· ${state.status}`);
    for (const profileRow of [sidebar, row]) {
      await expect(profileRow).toHaveAccessibleDescription(state.status);
      await expect(profileRow.locator('.profile-dot')).toHaveCSS('border-top-color', 'rgb(18, 52, 86)');
      await expect(profileRow.locator('.profile-dot')).toHaveCSS('background-color',
        state.status === 'connected' ? 'rgb(18, 52, 86)' : 'rgba(0, 0, 0, 0)');
    }
    if ('idleSeconds' in state) await expect(sidebar).toHaveAttribute('title', 'Disconnected after 5 minutes of inactivity. Use Connect to reconnect.');
    if (state.status === 'connected') {
      const other = page.getByRole('treeitem', { name: 'Other profile', exact: true });
      await other.click();
      await expect(other).toHaveAttribute('aria-selected', 'true');
      await expect(other).toHaveAccessibleDescription('disconnected');
      await expect(other.locator('.profile-dot')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(sidebar).toHaveAttribute('aria-selected', 'false');
      for (const profileRow of [sidebar, row]) {
        await expect(profileRow).toHaveAccessibleDescription('connected');
        await expect(profileRow.locator('.profile-dot')).toHaveCSS('background-color', 'rgb(18, 52, 86)');
      }
    }
    expect(await status.evaluate((element) =>
      element.scrollWidth <= element.clientWidth &&
      element.getBoundingClientRect().right <= element.parentElement!.getBoundingClientRect().right,
    )).toBe(true);
  }
});

test('tests a draft and browses the Keys tab on a read-only Redis connection', async ({ cacheg }) => {
  const { port, stop, close } = await startRedis();
  cacheg.onCleanup(close);
  const binary = Buffer.from('root:binary:\0\xff\n', 'latin1');
  const similar = Buffer.from('root:binary:\0\xfe\n', 'latin1');
  await seedRedis(port, [
    ...Array.from({ length: 3000 }, (_, index) => ['SET', `key-${index}`, 'ignored']),
    ['SELECT', '1'],
    ['SET', binary, 'secret-value-never-shown', 'EX', '150'],
    ['SET', similar, 'another-value'],
    ['SET', 'root:plain', 'another-value'],
    ['HSET', 'metadata-hash', 'field', 'another-value'],
  ]);
  const { page } = await cacheg.launch();
  await openView(page, 'Connections');
  const view = page.getByTestId('connections-view');
  await view.getByRole('button', { name: 'New Profile' }).click();
  await view.getByLabel('Server type').selectOption('valkey');
  await view.getByLabel('Host', { exact: true }).fill('127.0.0.1');
  await view.getByLabel('Port', { exact: true }).fill(String(port));
  await view.getByRole('button', { name: 'Test Connection' }).click();
  await expect(view.getByText(/Test succeeded in .* Redis .* answered/)).toBeVisible();
  expect(await page.evaluate(() => window.cacheg.connections.listProfiles())).toEqual([]);
  await view.getByLabel('Name', { exact: true }).fill('Live server');
  await view.getByLabel('Read-only').check();
  await view.getByRole('button', { name: 'Save Profile' }).click();
  await view.getByRole('button', { name: 'Connect', exact: true }).click();
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  const list = keys.getByRole('tree', { name: 'Key list' });
  const load = keys.getByRole('button', { name: 'Load more' });
  await expect(keys).toBeVisible();
  const pattern = await keys.getByLabel('Pattern').boundingBox();
  const type = await keys.getByLabel('Type', { exact: true }).boundingBox();
  expect(type?.y).toBeCloseTo(pattern!.y, 0);
  await expect(load).toBeEnabled();
  await expect(keys.getByRole('status').filter({ hasText: /2,\d+ loaded, more available/ })).toBeVisible();
  await expect(keys.getByRole('button', { name: 'Stop', exact: true })).toBeDisabled();
  expect(await list.getByRole('treeitem').count()).toBeLessThan(70);
  await expect(list.getByRole('treeitem').first()).toBeVisible();

  // Hold a real page reply after IPC resolves so that Stop must discard it.
  await page.evaluate(() => {
    const api = window.cacheg.keys;
    const next = api.next;
    api.next = async (...args) => {
      const reply = await next(...args);
      return await new Promise((resolve) => {
        document.addEventListener('cacheg-release-test-page', () => {
          api.next = next;
          resolve(reply);
        }, { once: true });
        document.documentElement.dataset.testPageWaiting = 'true';
      });
    };
  });
  await load.click();
  await expect(page.locator('html')).toHaveAttribute('data-test-page-waiting', 'true');
  await keys.getByRole('button', { name: 'Stop', exact: true }).click();
  const stopped = await keys.getByText(/loaded · Listing stopped/).textContent();
  await page.evaluate(() => document.dispatchEvent(new Event('cacheg-release-test-page')));
  await expect(keys.getByText(/loaded · Listing stopped/)).toHaveText(stopped!);

  await keys.getByRole('spinbutton', { name: 'Database', exact: true }).fill('1');
  await keys.getByLabel('Pattern').fill('root:*');
  await keys.getByLabel('Type', { exact: true }).selectOption('string');
  await keys.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(keys.getByText('3 loaded · All keys loaded.', { exact: true })).toBeVisible();
  await expect(keys.getByRole('button', { name: 'Stop', exact: true })).toBeDisabled();
  const group = list.getByRole('treeitem', { name: /^root:/ });
  await expect(group.getByLabel('3 loaded keys')).toBeVisible();
  await group.click();
  await list.getByRole('treeitem', { name: /^binary:/ }).click();
  const binaryRow = list.getByRole('treeitem').filter({ hasText: '"\\x00\\xff\\x0a"' });
  await expect(binaryRow).toContainText('String');
  await binaryRow.click();
  const details = keys.getByRole('region', { name: 'Key details' });
  await expect(details.getByText('"root:binary:\\x00\\xff\\x0a"', { exact: true })).toBeVisible();
  await expect(details.getByText(/^\d+ B · value$/)).toBeVisible();
  await details.getByText('Exact bytes (Base64)').click();
  await expect(details.getByRole('textbox', { name: 'Exact bytes (Base64)' })).toHaveValue(binary.toString('base64'));
  await expect(details.getByLabel('TEXT value')).toHaveText('secret-value-never-shown');
  await expect(list.getByRole('treeitem').filter({ hasText: '"\\x00\\xfe\\x0a"' })).toBeVisible();

  await openView(page, 'Connections');
  const status = view.getByRole('region', { name: 'Connection status' });
  await expect(status.getByText(/Connected · Redis/)).toBeVisible();
  await expect(status.getByText(/Connected since/)).toBeVisible();
  await status.getByRole('button', { name: 'Open Keys', exact: true }).click();
  await expect(details.getByText(/^\d+ B · value$/)).toBeVisible();
  await page.getByRole('button', { name: 'Close Keys', exact: true }).click();
  await expect(keys).toHaveCount(0);
  await status.getByRole('button', { name: 'Open Keys', exact: true }).click();
  await expect(keys).toBeVisible();
  await keys.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(keys.getByText('Connect to browse keys.')).toBeVisible();
  await openView(page, 'Connections');
  await expect(status.getByText('Disconnected', { exact: true })).toBeVisible();
  await stop();
  await status.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(status.getByRole('alert')).toContainText('Could not reach the server');
});


test('measures Redis table sorting, scrolling and filters at the cap of a million keys', async ({ cacheg }) => {
  test.setTimeout(48_000);
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  for (let start = 0; start < 1_000_000; start += 4000) {
    await seedRedis(port, Array.from({ length: 4000 }, (_, offset) => {
      const index = start + offset;
      const name = `bench:${String(index).padStart(7, '0')}`;
      if (index % 5 === 1) return ['HSET', name, 'field', '1'];
      const value = index % 3 === 0 ? 'x'.repeat(256) : '1';
      return index % 2 === 0 ? ['SET', name, value, 'EX', '3600'] : ['SET', name, value];
    }));
  }
  const { page } = await cacheg.launch();
  page.setDefaultTimeout(6000);
  // Create and connect through the same renderer and IPC used by the other tab tests.
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Large key group');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByRole('button', { name: 'Save Profile' }).click();

  const cdp = await page.context().newCDPSession(page);
  const trace: Array<{ name: string; pid: number; tid: number; ts: number; dur?: number }> = [];
  cdp.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value) {
      const name = event.name;
      if (name?.includes('Task') || name?.includes('DoWork') || name?.startsWith('keys-')) {
        trace.push({ name, pid: Number(event.pid), tid: Number(event.tid), ts: Number(event.ts), dur: Number(event.dur) });
      }
    }
  });
  await cdp.send('Tracing.start', { categories: 'toplevel,devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing' });
  const heap = async () => {
    const usage = await cdp.send('Runtime.getHeapUsage');
    return usage.usedSize + (usage.backingStorageSize ?? 0);
  };
  const baseline = await heap();
  let peak = baseline;
  await page.evaluate(() => performance.mark('keys-load-start'));
  await profiles.getByRole('button', { name: 'Connect', exact: true }).click();
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  const list = keys.getByRole('tree', { name: 'Key list' });
  const group = list.getByRole('treeitem', { name: /^bench:/ });
  const status = keys.getByRole('status').filter({ hasText: /loaded/ });
  await expect(group).toBeVisible();
  await group.click();

  await loadKeysToCap(keys);
  await expect(status).toContainText('100,000 loaded · List limit reached');
  peak = Math.max(peak, await heap());
  await page.evaluate(() => performance.mark('keys-load-end'));
  await expect(group.getByLabel('100,000 loaded keys')).toBeVisible();
  expect(await list.getByRole('treeitem').count()).toBeLessThan(70);
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await group.evaluate((element) => {
    performance.mark('keys-expand-start');
    (element as HTMLElement).click();
  });
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    performance.mark('keys-expand-end');
    resolve();
  }))));
  peak = Math.max(peak, await heap());
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(list.locator('[data-key-index="100000"]')).toBeInViewport();
  expect(await list.getByRole('treeitem').count()).toBeLessThan(70);

  await keys.getByRole('button', { name: 'Table', exact: true }).click();
  const table = keys.getByRole('table', { name: 'Key table' });
  await expect(table).toHaveAttribute('aria-rowcount', '100001');
  await expect(table.getByText(/^\d+ B$/).first()).toBeVisible();
  const nameSort = table.getByRole('button', { name: 'Name', exact: true });
  await nameSort.evaluate((button) => {
    performance.mark('keys-sort-start');
    (button as HTMLButtonElement).click();
  });
  await expect(table.locator('th[aria-sort="ascending"]')).toBeVisible();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => {
    performance.mark('keys-sort-end');
    resolve();
  }))));
  await table.evaluate((element) => {
    performance.mark('keys-scroll-start');
    element.parentElement!.scrollTop = element.parentElement!.scrollHeight;
  });
  await expect(table.locator('[data-table-key-index="99999"]')).toBeInViewport();
  await page.evaluate(() => performance.mark('keys-scroll-end'));
  expect(await table.locator('[data-table-key-index]').count()).toBeLessThan(70);

  async function applyDetailFilters() {
    await table.getByRole('button', { name: 'Filter Type', exact: true }).click();
    await keys.getByLabel('Type is').selectOption('string');
    await keys.getByRole('button', { name: 'Apply filter' }).click();
    await table.getByRole('button', { name: 'Filter Remaining time', exact: true }).click();
    await keys.getByLabel('Amount', { exact: true }).fill('2');
    await keys.getByLabel('Unit', { exact: true }).selectOption('h');
    await keys.getByRole('button', { name: 'Apply filter' }).click();
    await table.getByRole('button', { name: 'Filter Size', exact: true }).click();
    await keys.getByRole('form', { name: 'Filter Size' }).getByLabel('Size', { exact: true }).selectOption('more');
    await keys.getByLabel('Amount', { exact: true }).fill('200');
    await keys.getByRole('button', { name: 'Apply filter' }).click();
  }

  // Verify that filtering a capped listing is cancellable. The real-server
  // runner covers a full 100,000-key metadata pass without browser tracing.
  await page.evaluate(() => performance.mark('keys-filters-start'));
  await applyDetailFilters();
  const filterStatus = keys.getByRole('status').filter({ hasText: /of 100,000 loaded/ });
  await expect(filterStatus).toContainText('Reading details');
  await keys.getByRole('button', { name: 'Stop details', exact: true }).click();
  await expect(filterStatus).toContainText('pending');
  const matched = await filterStatus.textContent();
  peak = Math.max(peak, await heap());
  const filterMillis = await page.evaluate(() => {
    performance.mark('keys-filters-end');
    return performance.measure('keys-filter-duration', 'keys-filters-start', 'keys-filters-end').duration;
  });
  await keys.getByRole('button', { name: 'Clear all filters', exact: true }).click();
  await table.getByRole('button', { name: 'Size', exact: true }).evaluate((button) => {
    performance.mark('keys-detail-sort-start');
    (button as HTMLButtonElement).click();
  });
  await expect(table.locator('th[aria-sort="ascending"]')).toContainText('Size');
  await page.evaluate(() => performance.mark('keys-detail-sort-end'));
  const complete = new Promise<void>((resolve) => cdp.once('Tracing.tracingComplete', () => resolve()));
  await cdp.send('Tracing.end');
  await complete;
  const longest = (phase: string) => {
    const start = trace.find((event) => event.name === `keys-${phase}-start`)!;
    const end = trace.find((event) => event.name === `keys-${phase}-end`)!;
    const sameThread = trace.filter((event) => event.pid === start.pid && event.tid === start.tid
      && event.dur && event.ts + event.dur >= start.ts && event.ts <= end.ts);
    const tasks = sameThread.filter((event) => event.name === 'RunTask'
      || event.name === 'ThreadControllerImpl::RunTask' || event.name === 'ThreadControllerImpl::DoWork');
    expect(tasks.length, `renderer task trace for ${phase}: ${[...new Set(sameThread.map((event) => event.name))]}`).toBeGreaterThan(0);
    return Math.max(...tasks.map((event) => event.dur!)) / 1000;
  };
  const loadTask = longest('load');
  const expandTask = longest('expand');
  const mib = (bytes: number) => (bytes / 1024 ** 2).toFixed(1);
  console.log(`100,000 loaded Redis keys: longest renderer task loading ${loadTask.toFixed(1)} ms, expanding ${expandTask.toFixed(1)} ms; sampled renderer JS heap + backing storage ${mib(baseline)} → ${mib(peak)} MiB`);
  const sortTask = longest('sort');
  const detailTask = longest('detail-sort');
  const scrollTask = longest('scroll');
  console.log(`100,000-key table: longest renderer task sorting by name ${sortTask.toFixed(1)} ms, sorting by size ${detailTask.toFixed(1)} ms, scrolling ${scrollTask.toFixed(1)} ms`);
  console.log(`Redis capped table before stopping detail reads: ${matched}; ${(filterMillis / 1000).toFixed(2)} s total, longest renderer task ${longest('filters').toFixed(1)} ms; sampled heap + backing storage ${mib(peak)} MiB`);

  // Apply all three real filters to a fixed prefix and check every match
  // without a browser deadline on thousands of serial metadata calls.
  await keys.getByLabel('Pattern', { exact: true }).fill('bench:00000*');
  await keys.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(status).toHaveText('100 loaded · All keys loaded.');
  await applyDetailFilters();
  const expected = Array.from({ length: 100 }, (_, n) => n).filter((n) => n % 6 === 0 && n % 5 !== 1).length;
  await expect(keys.getByRole('status').filter({ hasText: 'of 100 loaded' })).toHaveText(`${expected} of 100 loaded`);
});
