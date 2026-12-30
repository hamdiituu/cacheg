import { expect, test } from '../fixtures/cacheg-test.js';
import { addNote, openView, setNote } from '../helpers/ui.js';

test('pointer insertion, escape, split, resize, restore and collapse keep one editor', async ({ cacheg }) => {
  let { page } = await cacheg.launch();
  await addNote(page);
  await setNote(page, 'untitled draft');
  const note = () => page.locator('[data-tab-kind=note]');
  const surface = () => page.locator('[data-group-surface]');
  const welcome = page.locator('[data-tab-kind=welcome]');
  const editor = await page.getByTestId('note-editor').elementHandle();
  const first = (await welcome.boundingBox())!;
  await note().locator('[data-tab-select]').hover();
  await page.mouse.down();
  await page.mouse.move(first.x + 3, first.y + 15, { steps: 6 });
  await expect(page.locator('[data-preview=insert]')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('[data-tab-id]').first()).toHaveAttribute('data-tab-kind', 'welcome');
  await note().locator('[data-tab-select]').dragTo(welcome, { targetPosition: { x: 4, y: 12 } });
  await expect(page.locator('[data-tab-id]').first()).toHaveAttribute('data-tab-kind', 'note');
  const box = (await surface().boundingBox())!;
  await note().hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 15, box.y + 120, { steps: 5 });
  await expect(page.locator('[data-preview=right]')).toBeVisible();
  await page.mouse.up();
  await expect(page.getByTestId('workspace-tab-scroll')).toHaveCount(2);
  await expect(surface()).toHaveCount(2);
  expect(await editor!.evaluate((el) => el.isConnected)).toBe(true);
  await expect(page.getByTestId('note-editor').locator('.view-lines')).toContainText('untitled draft');
  const divider = page.getByRole('separator', { name: 'Resize editor groups' });
  const x = (await divider.boundingBox())!.x;
  await divider.press('ArrowRight');
  await expect.poll(async () => (await divider.boundingBox())!.x).toBeGreaterThan(x);
  page = (await cacheg.relaunch()).page;
  await expect(surface()).toHaveCount(2);
  await expect(page.getByTestId('note-editor').locator('.view-lines')).toContainText('untitled draft');
  await page.locator('[data-strip="1"] [data-tab-select]').dragTo(page.locator('[data-strip="0"]'), { targetPosition: { x: 4, y: 12 } });
  await expect(page.locator('[data-strip]')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+Backslash');
  await expect(page.locator('[data-strip]')).toHaveCount(2);
  await page.locator('[data-strip="1"] [data-tab-close]').click();
  await expect(page.locator('[data-strip]')).toHaveCount(1);
});

test('dragging at the strip edges moves a tab across overflow in both directions', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  for (let i = 0; i < 12; i++) await openView(page, 'New Note', 'File');
  const strip = page.getByTestId('workspace-tab-scroll');
  const tabs = strip.locator('[data-tab-id]');
  const id = await tabs.last().getAttribute('data-tab-id');
  const box = (await strip.boundingBox())!;
  for (const left of [true, false]) {
    await (left ? tabs.last() : tabs.first()).locator('[data-tab-select]').hover();
    await page.mouse.down();
    await page.mouse.move(box.x + (left ? 2 : box.width - 2), box.y + 14, { steps: 5 });
    await expect.poll(() => strip.evaluate((el, toLeft) => toLeft ? el.scrollLeft :
      el.scrollWidth - el.clientWidth - el.scrollLeft, left)).toBeLessThan(1);
    await page.mouse.up();
    await expect(left ? tabs.first() : tabs.last()).toHaveAttribute('data-tab-id', id!);
  }
  await tabs.last().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Split Right' }).click();
  await expect(strip).toHaveCount(2);
  await page.locator('[data-strip="1"] [data-tab-select]').dragTo(page.locator('[data-group-surface="0"]'));
  await expect(strip).toHaveCount(1);
  await expect(tabs).toHaveCount(13);
});

test('tab labels, modified indicator, pin and middle-click close work', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await addNote(page);
  await setNote(page, 'modified');
  const tab = page.locator('[data-tab-kind=note]');
  await expect(tab.locator('[data-tab-select] > svg')).toBeVisible();
  await expect(tab.locator('[data-tab-close]')).toHaveAttribute('data-dirty', 'true');
  await tab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin Tab', exact: true }).click();
  await expect(tab.locator('[data-tab-close]')).toHaveCount(0);
  await tab.getByRole('button', { name: /^Unpin/ }).click();
  await expect(tab).toHaveAttribute('data-tab-pinned', 'false');
  await tab.click({ button: 'middle' });
  await expect(tab).toHaveCount(0);
});
