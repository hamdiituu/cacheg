import { createServer, type AddressInfo, type Socket } from 'node:net';
import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';

test('explains a busy or refused Memcached snapshot and opens a typed binary name', async ({ cacheg }) => {
  const key = Buffer.from([0x61, 0x3a, 0x00, 0xff]).toString('base64');
  const sockets = new Set<Socket>();
  let refusal = 'BUSY currently processing crawler request';
  let metadataCommand = '';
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
        else if (line === 'lru_crawler metadump all') socket.write(refusal + '\r\n');
        else if (line.startsWith('mg ')) {
          metadataCommand = line;
          socket.write(line === `mg ${key} b s t u` ? 'HD s3 t50\r\n' : 'EN\r\n');
        } else socket.write('ERROR\r\n');
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const { address, port } = server.address() as AddressInfo;
    expect(address).toBe('127.0.0.1');
    const { page } = await cacheg.launch();
    await openView(page, 'Connections');
    const profiles = page.getByTestId('connections-view');
    await profiles.getByRole('button', { name: 'New Profile' }).click();
    await profiles.getByLabel('Server type').selectOption('memcached');
    await profiles.getByLabel('Name', { exact: true }).fill('Memcached fixture');
    await profiles.getByLabel('Port', { exact: true }).fill(String(port));
    await profiles.getByLabel('Read-only').check();
    await profiles.getByRole('button', { name: 'Save Profile' }).click();
    await profiles.getByRole('button', { name: 'Connect', exact: true }).click();

    const keys = page.getByRole('region', { name: 'Keys', exact: true });
    await expect(keys.getByText(/snapshot that may be incomplete/)).toBeVisible();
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
    await expect(details.getByText(/^\d+ s$/)).toBeVisible();
    expect(metadataCommand).toBe(`mg ${key} b s t u`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
