import { expect, test } from '../fixtures/cacheg-test.js';
import { addNote, newNote, openView, setNote } from '../helpers/ui.js';

test('opens one Welcome tab and shows the bundled 0.1.0 release', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await expect(page.getByRole('heading', { name: 'Welcome to CacheG' })).toBeVisible();
  await expect(page.getByTestId('welcome-cacheg-brand')).toHaveAccessibleName('CacheG');
  await expect(page.getByText('No connection profiles yet.')).toBeVisible();
  await page.getByTestId('welcome-view').getByRole('button', { name: 'Release Notes' }).click();
  const notes = page.getByTestId('release-notes-view');
  await expect(notes.getByRole('heading', { name: 'CacheG 0.1.0' })).toBeVisible();
  await expect(notes.locator('[data-release-version]')).toHaveCount(1);
  await openView(page, 'Welcome');
  await expect(page.locator('[data-tab-kind=welcome]')).toHaveCount(1);
  await openView(page, 'Release Notes');
  await expect(page.locator('[data-tab-kind=release-notes]')).toHaveCount(1);
});

test('workspace tabs have independent scrolling and reveal the active tab', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  for (let i = 0; i < 11; i++) await newNote(page);
  const strip = page.getByTestId('workspace-tab-scroll');
  const thumb = page.getByTestId('workspace-tab-scrollbar-thumb');
  await expect(thumb).toBeVisible();
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await openView(page, 'Welcome');
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBe(0);
});

test('close handshake flushes the workspace while a save is pending', async ({ cacheg }) => {
  let { page } = await cacheg.launch();
  await addNote(page);
  await setNote(page, 'Still here after restart');
  const sidebar = page.getByRole('separator', { name: 'Resize sidebar' });
  await sidebar.press('ArrowRight');
  const width = await sidebar.getAttribute('aria-valuenow');
  page = (await cacheg.relaunch()).page;
  await expect(page.getByRole('separator', { name: 'Resize sidebar' })).toHaveAttribute('aria-valuenow', width!);
  await expect(page.getByTestId('note-editor').locator('.view-lines')).toContainText('Still here after restart');
});

test('theme follows system changes and retained settings persist', async ({ cacheg }) => {
  let { page } = await cacheg.launch();
  await openView(page, 'Settings');
  const settings = () => page.getByTestId('settings-view');
  const theme = (name: string) => settings().getByRole('radiogroup', { name: 'Application theme' }).getByRole('radio', { name });
  await theme('Light theme').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await theme('Dark theme').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await theme('System theme').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await settings().getByLabel('Font size').fill('18');
  await settings().getByLabel('Font size').press('Enter');
  await settings().getByLabel('Retention days').fill('21');
  await settings().getByLabel('Retention days').press('Enter');
  await settings().getByLabel('Word wrap').check();
  await settings().getByLabel('Show New note').uncheck();
  await settings().getByLabel('Show Search').uncheck();
  await expect(page.getByTestId('workspace-tab-actions')).toHaveCount(0);
  page = (await cacheg.relaunch()).page;
  await expect(theme('System theme')).toBeChecked();
  await expect(settings().getByLabel('Font size')).toHaveValue('18');
  await expect(settings().getByLabel('Retention days')).toHaveValue('21');
  await expect(settings().getByLabel('Word wrap')).toBeChecked();
  await expect(page.getByTestId('workspace-tab-actions')).toHaveCount(0);
  await settings().getByLabel('Show Search').check();
  await expect(page.getByTestId('workspace-tab-actions').getByRole('button', { name: 'Command Palette' })).toBeVisible();
});

test('command palette and native menu events open retained views', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await page.keyboard.press('ControlOrMeta+K');
  const field = page.getByRole('combobox', { name: 'Search commands and saved items' });
  await field.fill('activity');
  await field.press('Enter');
  await expect(page.getByTestId('activity-log-view')).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Application menu' })).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { deliverEvent(event: string, payload: string): void })
    .deliverEvent('cacheg:event:menu', 'settings'));
  await expect(page.getByTestId('settings-view')).toBeVisible();
});

test('the fixture stops the backend when the browser context closes first', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await page.context().close();
  await cacheg.close();
  const restarted = await cacheg.relaunch();
  await expect(restarted.page.getByRole('heading', { name: 'Welcome to CacheG' })).toBeVisible();
});
