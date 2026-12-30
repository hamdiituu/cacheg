import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';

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
  await expect(page.getByRole('treeitem', { name: 'Switched profile', exact: true })).toContainText('Valkey');

  const id = await page.evaluate(async () => (await window.cacheg.connections.listProfiles())[0]?.id);
  expect(id).toBeTruthy();
  const states = [
    { status: 'disconnected' },
    { status: 'connecting' },
    { status: 'connected', connectedAt: 1, server: { serverType: 'valkey', address: 'localhost:5709', version: '9.0.0', durationMs: 1 } },
    { status: 'error', durationMs: 1, error: { category: 'Unreachable', message: 'Could not reach the server.' } },
  ];
  for (const state of states) {
    await page.evaluate((payload) => (window as unknown as { deliverEvent(event: string, value: unknown): void })
      .deliverEvent('cacheg:event:connection-state', payload), { id, state });
    const status = row.locator('.profile-status');
    await expect(status).toHaveText(`· ${state.status}`);
    expect(await status.evaluate((element) =>
      element.scrollWidth <= element.clientWidth &&
      element.getBoundingClientRect().right <= element.parentElement!.getBoundingClientRect().right,
    )).toBe(true);
  }
});

test('tests a draft and browses the Keys tab on a read-only Redis connection', async ({ cacheg }) => {
  const executable = process.env.CACHEG_REDIS_SERVER || 'redis-server';
  try {
    execFileSync(executable, ['--version'], { stdio: 'ignore' });
  } catch (error) {
    if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') {
      test.skip(true, 'redis-server was not found');
    }
    throw error;
  }
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject);
    reservation.listen(0, '127.0.0.1', resolve);
  });
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  const directory = await mkdtemp(join(tmpdir(), 'cacheg-e2e-redis-'));
  const server = spawn(executable, [
    '--bind', '127.0.0.1', '--protected-mode', 'yes', '--port', String(port),
    '--dir', directory, '--save', '', '--appendonly', 'no', '--daemonize', 'no',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise<void>((resolve) => server.once('close', () => resolve()));
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('redis-server did not become ready')), 5_000);
    const output = (chunk: Buffer) => {
      if (chunk.toString().includes('Ready to accept connections')) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout.on('data', output);
    server.stderr.on('data', output);
    server.once('error', (error) => { clearTimeout(timer); reject(error); });
    server.once('exit', (code) => { clearTimeout(timer); reject(new Error(`redis-server exited with ${code}`)); });
  });
  const stop = async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM');
      await Promise.race([closed, delay(2_000)]);
      if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    }
    await closed;
  };

  try {
    await ready;
    const lsof = execFileSync('lsof', ['-nP', '-a', '-p', String(server.pid), '-i', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
    expect(lsof.split('\n').filter((line) => line.startsWith('n'))).toEqual([`n127.0.0.1:${port}`]);
    const binary = Buffer.from('root:binary:\0\xff\n', 'latin1');
    const similar = Buffer.from('root:binary:\0\xfe\n', 'latin1');
    await seedRedis(port, [
      ...Array.from({ length: 1300 }, (_, index) => ['SET', `key-${index}`, 'ignored']),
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
    const list = keys.getByRole('tree', { name: 'Key list' });
    const load = keys.getByRole('button', { name: 'Load more' });
    await expect(keys).toBeVisible();
    await expect(load).toBeEnabled();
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

    await keys.getByLabel('Database').fill('1');
    await keys.getByLabel('Pattern').fill('root:*');
    await keys.getByLabel('Type', { exact: true }).selectOption('string');
    await keys.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(keys.getByText('3 loaded', { exact: true })).toBeVisible();
    await list.getByRole('treeitem', { name: '"root:"', exact: true }).click();
    await list.getByRole('treeitem', { name: '"binary:"', exact: true }).click();
    const binaryRow = list.getByRole('treeitem').filter({ hasText: '"\\x00\\xff\\x0a"' });
    await expect(binaryRow).toContainText('string');
    await binaryRow.click();
    const details = keys.getByRole('region', { name: 'Key details' });
    await expect(details.getByText('"root:binary:\\x00\\xff\\x0a"', { exact: true })).toBeVisible();
    await expect(details.getByText(/bytes \(memory\)/)).toBeVisible();
    await details.getByText('Exact bytes (Base64)').click();
    await expect(details.getByRole('textbox', { name: 'Exact bytes (Base64)' })).toHaveValue(binary.toString('base64'));
    await expect(details).not.toContainText('secret-value-never-shown');
    await expect(list.getByRole('treeitem').filter({ hasText: '"\\x00\\xfe\\x0a"' })).toBeVisible();

    await openView(page, 'Connections');
    const status = view.getByRole('region', { name: 'Connection status' });
    await expect(status.getByText(/Connected · Redis/)).toBeVisible();
    await expect(status.getByText(/Connected since/)).toBeVisible();
    await status.getByRole('button', { name: 'Open Keys', exact: true }).click();
    await expect(details.getByText(/bytes \(memory\)/)).toBeVisible();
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
  } finally {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
});


async function seedRedis(port: number, commands: Array<Array<string | Buffer>>): Promise<void> {
  const chunks = commands.flatMap((command) => [
    Buffer.from(`*${command.length}\r\n`),
    ...command.flatMap((arg) => {
      const bytes = Buffer.from(arg);
      return [Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n')];
    }),
  ]);
  const socket = connect({ host: '127.0.0.1', port });
  try {
    await new Promise<void>((resolve, reject) => {
      let pending = '';
      let replies = 0;
      socket.setTimeout(5000, () => reject(new Error('Redis seed timed out')));
      socket.on('error', reject);
      socket.on('data', (data) => {
        pending += data.toString('ascii');
        const lines = pending.split('\r\n');
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('+OK') && !line.startsWith(':')) {
            reject(new Error('Unexpected Redis fixture reply'));
            return;
          }
          if (++replies === commands.length) resolve();
        }
      });
      socket.once('connect', () => socket.write(Buffer.concat(chunks)));
    });
  } finally {
    socket.destroy();
  }
}
