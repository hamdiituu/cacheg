import { expect, test } from '../fixtures/cacheg-test.js';
import { addNote, setNote } from '../helpers/ui.js';

test('the desktop CSP blocks inline scripts and allows the note editor and worker', async ({ cacheg }) => {
  const { page } = await cacheg.launch();
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to|Could not create web worker/u.test(message.text())) violations.push(message.text());
  });
  await addNote(page);
  await setNote(page, 'scope stays local');
  expect(violations).toEqual([]);
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'document.body.dataset.insecureScript = "executed"';
    document.body.append(script);
  });
  await expect.poll(() => violations.some((text) => /inline script/i.test(text))).toBe(true);
  await expect(page.locator('body')).not.toHaveAttribute('data-insecure-script', 'executed');
});
