import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';

async function feed(response: 'valid' | 'bad-checksum' | 'missing' | 'current' = 'valid') {
  const payload = 'fake update package';
  const hash = createHash('sha512').update(response === 'bad-checksum' ? 'different content' : payload).digest('base64');
  const version = response === 'current' ? '0.1.0' : '0.2.0';
  const requests: Array<{ path: string; id?: string }> = [];
  const server = createServer((request, reply) => {
    const path = request.url ?? '';
    requests.push({ path, id: request.headers['x-cacheg-device-id'] as string | undefined });
    if (/latest(?:-mac|-linux)?\.yml$/.test(path)) {
      reply.end(`version: ${version}\nfiles:\n  - url: setup.bin\n    sha512: ${hash}\n    size: ${payload.length}\n`);
    } else if (response === 'missing') {
      reply.writeHead(404).end();
    } else {
      reply.end(payload);
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/update`, requests,
    close: () => new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

test('without a feed startup makes no check and update actions are hidden', async ({ cacheg }) => {
  const server = await feed();
  try {
    const { page } = await cacheg.launch();
    await openView(page, 'Settings');
    await expect(page.getByRole('heading', { name: 'About & updates', exact: true })).toBeVisible();
    await expect(page.getByTestId('settings-view').getByText('CacheG 0.1.0', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Updates|Check for updates/, exact: true })).toHaveCount(0);
    const result = await page.evaluate(() => window.cacheg.updates.check());
    expect(result.phase).toBe('not-supported');
    expect(server.requests).toEqual([]);
  } finally { await server.close(); }
});

test('declining consent leaves the available update and supports the platform delivery action', async ({ cacheg }) => {
  const server = await feed();
  try {
    const { page } = await cacheg.launch({ feed: server.url });
    await expect(page.getByRole('button', { name: 'Update available', exact: true })).toBeVisible();
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
    await page.getByRole('button', { name: 'Update available', exact: true }).click();
    const view = page.getByTestId('updates-view');
    await expect(view.getByText(/v0\.2\.0.*available/).first()).toBeVisible();
    if (process.platform === 'win32') {
      await expect(view.getByRole('link', { name: 'Download installer' })).toHaveAttribute('href', `${server.url}/setup.bin`);
    } else {
      await view.getByRole('button', { name: 'Download now' }).click();
      await expect(view.getByRole('button', { name: 'Restart & Install' })).toBeVisible();
      expect(server.requests.at(-1)?.path).toBe('/update/setup.bin');
      expect(server.requests.at(-1)?.id).toBe(server.requests[0]?.id);
    }
  } finally { await server.close(); }
});

for (const response of ['bad-checksum', 'missing'] as const) {
  test(`rejects a ${response} package from the injected local feed`, async ({ cacheg }) => {
    test.skip(process.platform === 'win32', 'Windows delivers an installer link.');
    const server = await feed(response);
    try {
      const { page } = await cacheg.launch({ feed: server.url });
      await page.getByRole('button', { name: 'Update available', exact: true }).click();
      const view = page.getByTestId('updates-view');
      await view.getByRole('button', { name: 'Download now' }).click();
      await expect(view.getByText(response === 'missing' ? /404/ : /checksum mismatch/)).toBeVisible();
      await expect(view.getByRole('button', { name: 'Restart & Install' })).toHaveCount(0);
    } finally { await server.close(); }
  });
}

test('configured feed keeps Updates reachable from Settings even when current', async ({ cacheg }) => {
  const server = await feed('current');
  try {
    const { page } = await cacheg.launch({ feed: server.url });
    await openView(page, 'Settings');
    await expect(page.getByRole('heading', { name: 'About & updates', exact: true })).toBeVisible();
    await expect(page.getByTestId('settings-view').getByText('CacheG 0.1.0', { exact: true })).toBeVisible();
    await page.getByTestId('settings-view').getByRole('button', { name: 'Updates', exact: true }).click();
    await expect(page.getByTestId('updates-view').getByText('You are up to date.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Update available', exact: true })).toHaveCount(0);
  } finally { await server.close(); }
});
