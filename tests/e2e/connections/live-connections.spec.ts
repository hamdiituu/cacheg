import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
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

test('tests an unsaved draft, connects to real Redis, disconnects and displays errors', async ({ cacheg }) => {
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
    await view.getByRole('button', { name: 'Save Profile' }).click();
    await view.getByRole('button', { name: 'Connect', exact: true }).click();
    const status = view.getByRole('region', { name: 'Connection status' });
    await expect(status.getByText(/Connected · Redis/)).toBeVisible();
    await expect(status.getByText(/Connected since/)).toBeVisible();
    await status.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(status.getByText('Disconnected', { exact: true })).toBeVisible();
    await stop();
    await status.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(status.getByRole('alert')).toContainText('Could not reach the server');
  } finally {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
});
