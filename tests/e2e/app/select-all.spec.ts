import { expect, test } from '../fixtures/cacheg-test.js';
import { addNote, openView, setNote } from '../helpers/ui.js';

test('Select All stays in the note or text field being used', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  await addNote(page);
  await setNote(page, 'first note');
  await setNote(page, 'replacement only');
  await expect(page.getByTestId('note-editor').locator('.view-lines')).not.toContainText('first note');
  await openView(page, 'Connections');
  const search = page.getByRole('textbox', { name: 'Search connections' });
  await search.fill('abc');
  await search.press('ControlOrMeta+A');
  await search.press('z');
  await expect(search).toHaveValue('z');
  await page.getByTestId('connections-view').getByRole('heading', { name: 'Connections' }).click();
  await page.keyboard.press('ControlOrMeta+A');
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('');
});
