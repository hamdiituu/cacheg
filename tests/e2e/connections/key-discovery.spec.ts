import { createServer, type AddressInfo, type Socket } from 'node:net';
import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { seedRedis, startRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';

test.describe.configure({ timeout: 30_000 });

async function createProfile(page: Page, port: number) {
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  const name = profiles.getByLabel('Name', { exact: true });
  await name.fill('Discovery fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  return { profiles, name, status: profiles.getByRole('region', { name: 'Connection status' }) };
}

test('offers Connect after save and links from an empty database to loaded keys', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [
    ['SELECT', '3'],
    ['SET', 'prefix-needle-tail', 'ready'],
    ['SET', 'prefix-star*-tail', 'ready'],
    ['SET', 'prefix-path\\one-tail', 'ready'],
    ['SET', 'prefix-box[?]-tail', 'ready'],
  ]);
  const { page } = await cacheg.launch();
  const { profiles, status, name } = await createProfile(page, port);
  const connect = status.getByRole('button', { name: 'Connect', exact: true });
  await expect(connect).toBeInViewport();
  await name.fill('Edited fixture');
  await expect(connect).toBeDisabled();
  await expect(connect).toHaveAccessibleDescription('Save or discard profile changes to connect.');
  await profiles.getByRole('button', { name: 'Discard Changes', exact: true }).click();
  await connect.click();

  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  await expect(keys.getByText('Database 0 is empty.', { exact: true })).toBeVisible();
  const pattern = keys.getByLabel('Pattern', { exact: true });
  await expect(pattern).toHaveAccessibleDescription(/literal/);
  await keys.getByRole('group', { name: 'Databases with keys' }).getByRole('button', { name: 'DB 3 · 4 keys' }).click();
  await expect(keys.getByRole('spinbutton', { name: 'Database', exact: true })).toHaveValue('3');
  await expect(keys.getByText('4 loaded · All keys loaded.', { exact: true })).toBeVisible();

  for (const [input, name] of [
    ['needle', /prefix-needle-tail/], ['*\\**', /prefix-star\*-tail/], ['path\\one', /prefix-path.*one-tail/],
    ['*box\\[\\?\\]*', /prefix-box\[\?\]-tail/],
  ] as const) {
    await pattern.fill(input);
    await pattern.press('Enter');
    await expect(keys.getByRole('treeitem')).toHaveCount(1);
    await expect(keys.getByRole('treeitem', { name })).toBeVisible();
  }
  await keys.getByLabel('Type', { exact: true }).selectOption('hash');
  await keys.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(keys.getByText('No keys match the pattern or type filter.')).toBeVisible();
  await keys.getByRole('button', { name: 'Clear search filters' }).click();
  await expect(pattern).toHaveValue('');
  await expect(keys.getByLabel('Type', { exact: true })).toHaveValue('');
  await expect(keys.getByRole('treeitem')).toHaveCount(4);
});

test('shows an empty server and keeps manual database selection when INFO is denied', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const { page } = await cacheg.launch();
  const { status } = await createProfile(page, port);
  await status.getByRole('button', { name: 'Connect', exact: true }).click();
  const keys = page.getByRole('region', { name: 'Keys', exact: true });
  await keys.getByRole('group', { name: 'Keys view' }).getByRole('button', { name: 'List' }).click();
  await expect(keys.getByText('Database 0 is empty. No databases reported keys.')).toBeVisible();
  await keys.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await seedRedis(port, [['SELECT', '3'], ['SET', 'hidden-database', 'ready'], ['ACL', 'SETUSER', 'default', '-info']]);
  await keys.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(keys.getByText('Database 0 is empty.', { exact: true })).toBeVisible();
  await expect(keys.getByRole('group', { name: 'Databases with keys' })).toHaveCount(0);
  await expect(keys.getByRole('alert')).toHaveCount(0);
  await keys.getByRole('spinbutton', { name: 'Database', exact: true }).fill('3');
  await keys.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(keys.getByRole('treeitem', { name: /hidden-database/ })).toBeVisible();
});

test('keeps cancellation quiet and offers Retry next to a failed connection', async ({ cacheg }) => {
  const sockets = new Set<Socket>();
  let refuse = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.resume();
    if (refuse) socket.end('not Redis\r\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cacheg.onCleanup(async () => {
    const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  const address = server.address() as AddressInfo;
  expect(address.address).toBe('127.0.0.1');
  const { page } = await cacheg.launch();
  const { status } = await createProfile(page, address.port);
  const connect = status.getByRole('button', { name: 'Connect', exact: true });
  await connect.click();
  await status.getByRole('button', { name: 'Cancel Connection', exact: true }).click();
  await expect(connect).toBeEnabled();
  await expect(status.getByRole('alert')).toHaveCount(0);
  refuse = true;
  await connect.click();
  await expect(status.getByRole('alert')).toBeVisible();
  const retry = status.getByRole('button', { name: 'Retry', exact: true });
  await retry.click();
  await expect(status.getByRole('alert')).toBeVisible();
  await expect(retry).toBeEnabled();
});
