import { expect, test } from '../fixtures/cacheg-test.js';
import { openView } from '../helpers/ui.js';
import { seedRedis, startRedis } from '../helpers/redis.js';

const endings = ['Stop details', 'Clear sort', 'Clear all filters', 'List', 'Search', 'Close Keys', 'Disconnect', 'error'] as const;

for (const ending of endings) {
  test(`stops queued metadata work on ${ending}`, async ({ cacheg }) => {
    const { port, close } = await startRedis();
    try {
      await seedRedis(port, Array.from({ length: 160 }, (_, n) => ['SET', `sweep:${n}`, 'x']));
      const { page } = await cacheg.launch();
      await openView(page, 'Connections');
      const profiles = page.getByTestId('connections-view');
      await profiles.getByRole('button', { name: 'New Profile' }).click();
      await profiles.getByLabel('Name', { exact: true }).fill('Sweep fixture');
      await profiles.getByLabel('Port', { exact: true }).fill(String(port));
      await profiles.getByRole('button', { name: 'Save Profile' }).click();
      await profiles.getByRole('button', { name: 'Connect', exact: true }).click();
      const keys = page.getByRole('region', { name: 'Keys', exact: true });
      await expect(keys.getByText('160 loaded · All keys loaded.')).toBeVisible();

      await page.evaluate(() => {
        const api = window.cacheg.keys;
        const inspect = api.inspect;
        let calls = 0;
        api.inspect = (...args) => {
          const reply = inspect(...args);
          if (args[3] || args[2].length !== 32) return reply;
          document.documentElement.dataset.sweepCalls = String(++calls);
          void reply.catch(() => {});
          return new Promise((resolve, reject) => {
            document.addEventListener('release-key-sweep', (event) => {
              if ((event as CustomEvent<boolean>).detail) reject(new Error('Fixture metadata failure'));
              else void reply.then(resolve, reject);
            }, { once: true });
          });
        };
      });
      await keys.getByRole('button', { name: 'Table', exact: true }).click();

      if (ending === 'Clear all filters') {
        await keys.getByRole('button', { name: 'Filter Type', exact: true }).click();
        await keys.getByLabel('Type is').selectOption('string');
        await keys.getByRole('button', { name: 'Apply filter', exact: true }).click();
      } else {
        await keys.getByRole('table').getByRole('button', { name: 'Type', exact: true }).click();
      }
      const html = page.locator('html');
      await expect(html).toHaveAttribute('data-sweep-calls', '1');
      if (ending !== 'error') await page.getByRole('button', { name: ending, exact: true }).click();
      await page.evaluate((fail) => document.dispatchEvent(new CustomEvent('release-key-sweep', { detail: fail })), ending === 'error');

      if (ending === 'Stop details' || ending === 'error') {
        if (ending === 'error') await expect(keys.getByRole('alert')).toContainText('Fixture metadata failure');
        await expect(keys.getByRole('status').filter({ hasText: /\d+ pending/ })).toBeVisible();
        await expect(keys.getByRole('button', { name: 'Continue details' })).toBeEnabled();
      }
      await page.waitForTimeout(200); // A cancelled read finishing must not schedule another batch.
      await expect(html).toHaveAttribute('data-sweep-calls', '1');
      if (ending === 'Stop details' || ending === 'error') {
        await keys.getByRole('button', { name: 'Continue details' }).click();
        await expect(html).toHaveAttribute('data-sweep-calls', '2');
        await keys.getByRole('button', { name: 'Stop details' }).click();
        await page.evaluate(() => document.dispatchEvent(new CustomEvent('release-key-sweep')));
      }
    } finally {
      await close();
    }
  });
}
