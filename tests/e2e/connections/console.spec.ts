import type { Page } from '@playwright/test';
import { expect, test } from '../fixtures/cacheg-test.js';
import { startRedis, seedRedis } from '../helpers/redis.js';
import { openView } from '../helpers/ui.js';

test.describe.configure({ timeout: 45_000 });

async function open(page: Page, port: number, readOnly = false) {
  await openView(page, 'Connections');
  const profiles = page.getByTestId('connections-view');
  await profiles.getByRole('button', { name: 'New Profile' }).click();
  await profiles.getByLabel('Name', { exact: true }).fill('Console fixture');
  await profiles.getByLabel('Port', { exact: true }).fill(String(port));
  if (readOnly) await profiles.getByLabel('Read-only').check();
  await profiles.getByRole('button', { name: 'Save Profile' }).click();
  await profiles.getByRole('button', { name: 'Connect', exact: true }).press('Enter');
  const row = page.getByRole('treeitem', { name: 'Console fixture', exact: true });
  await expect(row.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open Console' }).click();
  const view = page.getByRole('region', { name: 'Console', exact: true });
  const input = view.getByRole('textbox', { name: 'Command' });
  const run = async (line: string) => {
    await input.fill(line);
    await input.press('Enter');
  };
  await input.fill('PING');
  await expect(view.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
  return { row, view, input, run, log: view.getByRole('log'), last: view.getByRole('article').last() };
}

test('runs a line or a selection, keeps history in memory, and tracks the database', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  const { page } = await cacheg.launch();
  const { view, input, run, log, last } = await open(page, port);
  await run('SET greeting "hello there"');
  await expect(last).toContainText('OK');
  await expect(input).toHaveValue('');
  await run('GET greeting');
  await expect(last).toContainText('hello there');
  await run('SELECT 3');
  await expect(view.getByTestId('console-database')).toHaveText('DB 3');
  await expect(page.getByRole('button', { name: 'Activate Console · DB 3 tab' })).toBeVisible();

  await input.fill('SET a 1\nLPUSH a nope\nSET b 2');
  await input.press('ControlOrMeta+a');
  await input.press('Enter');
  await expect(last).toContainText('WRONGTYPE');
  await expect(last).toContainText('1 more line was not run.');
  await run('EXISTS a b');
  await expect(last).toContainText('1');

  await input.press('ArrowUp');
  await expect(input).toHaveValue('EXISTS a b');
  await input.fill('GET "open');
  await input.press('Enter');
  await expect(last.getByRole('alert')).toHaveText('Unclosed quote.');
  await run('ACL SETUSER fixture on >private-word');
  await page.getByRole('dialog', { name: 'Run ACL SETUSER?' }).getByRole('button', { name: 'Cancel' }).click();
  await expect(log).not.toContainText('private-word');
  await input.fill('');
  await input.press('ArrowUp');
  await expect(input).not.toHaveValue(/private-word/);
});

test('completes commands, confirms destruction, stops a blocked command and refuses takeover', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'kept', 'yes']]);
  const { page } = await cacheg.launch();
  const { view, input, run, last } = await open(page, port);
  await input.fill('');
  await input.pressSequentially('hg');
  await expect(view.getByRole('option', { name: /^HGETALL/ })).toBeVisible();
  await input.press('Tab');
  await expect(input).toHaveValue('HGETALL ');

  await run('FLUSHDB');
  const dialog = page.getByRole('dialog', { name: 'Run FLUSHDB?' });
  await expect(dialog).toContainText('Console fixture');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(last).toContainText('Cancelled. Nothing was sent.');
  await run('GET kept');
  await expect(last).toContainText('yes');
  await run('FLUSHDB');
  await dialog.getByRole('button', { name: 'Run FLUSHDB' }).click();
  await expect(last).toContainText('OK');
  await run('MONITOR');
  await expect(last.getByRole('alert')).toContainText('takes over');

  await run('BLPOP queue 0');
  await expect(last).toContainText('Running…');
  await view.getByRole('button', { name: 'Stop' }).click();
  await expect(last.getByRole('alert')).toContainText('result is unknown');
  await run('PING');
  await expect(last).toContainText('PONG');
});

test('read-only console refuses writes, and the summary reads on request', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'kept', 'yes']]);
  const { page } = await cacheg.launch();
  const { row, view, run, last } = await open(page, port, true);
  await expect(view.getByText('Read-only', { exact: true })).toBeVisible();
  await run('GET kept');
  await expect(last).toContainText('yes');
  await run('SET kept no');
  await expect(last.getByRole('alert')).toContainText('disabled on a read-only connection');
  await run('FLUSHALL');
  await expect(last.getByRole('alert')).toContainText('read-only connection');

  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Server Summary' }).click();
  const summary = page.getByRole('region', { name: 'Server summary' });
  await expect(row).toHaveAttribute('aria-selected', 'true');
  const keys = summary.getByRole('table', { name: 'Keys per database' });
  await expect(keys.getByRole('row', { name: /DB 0/ })).toContainText('1');
  await expect(summary.getByText('No limit')).toBeVisible();
  await seedRedis(port, [['SET', 'second', 'yes']]);
  await summary.getByRole('button', { name: 'Refresh' }).click();
  await expect(keys.getByRole('row', { name: /DB 0/ })).toContainText('2');
});

test('DEL asks by default, and the settings list decides what asks', async ({ cacheg }) => {
  const { port, close } = await startRedis();
  cacheg.onCleanup(close);
  await seedRedis(port, [['SET', 'kept', 'yes']]);
  let { page } = await cacheg.launch();
  const { run, last } = await open(page, port);
  await run('del kept');
  const dialog = page.getByRole('dialog', { name: 'Run DEL?' });
  await expect(dialog).toContainText('Console fixture, DB 0');
  await expect(last).toContainText('Nothing has been sent.');
  await dialog.getByRole('button', { name: 'Choose which commands ask first' }).click();
  await expect(dialog).toHaveCount(0);

  const lists = () => page.getByRole('region', { name: 'Ask before running' });
  const redis = () => lists().getByRole('group', { name: 'Redis and Valkey' });
  const field = () => redis().getByRole('combobox');
  await expect(lists()).toBeInViewport();
  await expect(redis().getByRole('button', { name: 'Reset to defaults' })).toBeDisabled();
  await field().fill('monitor');
  await field().press('Enter');
  await expect(redis().getByRole('status')).toHaveText('The console does not run monitor, so it cannot be added.');
  await field().fill('exi');
  await field().press('ArrowDown');
  await field().press('Enter');
  await expect(redis().getByRole('button', { name: 'Remove EXISTS' })).toBeVisible();
  await redis().getByRole('button', { name: 'Remove DEL', exact: true }).click();
  await redis().getByRole('button', { name: 'Remove FLUSHDB' }).click();
  await expect(lists().getByRole('group', { name: 'Memcached' }).getByRole('button', { name: 'Remove delete' })).toBeVisible();
  await expect(page.getByTestId('settings-view')).not.toContainText('Saving settings');

  await page.getByRole('button', { name: 'Activate Console · DB 0 tab' }).click();
  await expect(last).toContainText('Cancelled. Nothing was sent.');
  await run('EXISTS kept');
  await page.getByRole('dialog', { name: 'Run EXISTS?' }).getByRole('button', { name: 'Run EXISTS' }).click();
  await expect(last).toContainText('1');
  await run('DEL kept');
  await expect(last).toContainText('1');
  await run('FLUSHDB');
  await expect(last).toContainText('OK');

  page = (await cacheg.relaunch()).page;
  await openView(page, 'Settings');
  await expect(redis().getByRole('button', { name: 'Remove EXISTS' })).toBeVisible();
  await expect(redis().getByRole('button', { name: 'Remove DEL', exact: true })).toHaveCount(0);
  await redis().getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(redis().getByRole('button', { name: 'Remove DEL', exact: true })).toBeVisible();
  await expect(redis().getByRole('button', { name: 'Remove EXISTS' })).toHaveCount(0);
});
