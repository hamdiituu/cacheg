import type { Locator, Page } from '@playwright/test';
import { expect } from '@playwright/test';

export async function openView(page: Page, name: 'Welcome' | 'Connections' | 'Settings' | 'Activity Log' | 'Release Notes') {
  if (name === 'Release Notes') {
    await page.keyboard.press('ControlOrMeta+K');
    const search = page.getByRole('combobox', { name: 'Search commands and saved items' });
    await search.fill(name);
    await page.getByRole('option').filter({ hasText: name }).click();
    return;
  }
  const label = name === 'Connections' ? 'Manage connections' : name;
  await page.getByRole('navigation', { name: 'Explorer' }).getByRole('button', { name: label, exact: true }).click();
}

export async function newNote(page: Page) {
  await page.getByTestId('workspace-tab-actions').getByTitle('New note', { exact: true }).click();
}

export async function addNote(page: Page) {
  await newNote(page);
  await expect(activeNote(page).locator('.view-lines')).toBeVisible();
}

export function activeNote(page: Page) {
  return page.locator('[data-group-surface]').getByTestId('note-editor');
}

export async function setNote(page: Page, value: string) {
  const note = activeNote(page);
  await note.locator('.view-lines').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(value);
  await expect(note.locator('.view-lines')).toContainText(value);
}

export async function createProfile(page: Page, name: string, password = '') {
  await openView(page, 'Connections');
  const view = page.getByTestId('connections-view');
  await view.getByRole('button', { name: 'New Profile' }).click();
  await view.getByLabel('Name', { exact: true }).fill(name);
  if (password) await view.getByLabel('Password', { exact: true }).fill(password);
  await view.getByRole('button', { name: 'Save Profile' }).click();
  await expect(view.getByRole('heading', { name: 'Edit Profile' })).toBeVisible();
}

/** Drive the real Load more button as soon as each part settles. */
export async function loadKeysToCap(keys: Locator) {
  return keys.locator('.keys-list-actions').evaluate((actions) => new Promise<number>((resolve, reject) => {
    const status = actions.querySelector('[role="status"]')!;
    const load = [...actions.querySelectorAll('button')].find((button) => button.textContent === 'Load more')!;
    let parts = 0;
    const finish = (error?: Error) => {
      observer.disconnect();
      window.clearTimeout(deadline);
      if (error) reject(error);
      else resolve(parts);
    };
    const next = () => {
      const text = status.textContent ?? '';
      if (text.includes('List limit reached')) finish();
      else if (text.includes('more available') && !load.disabled) {
        if (++parts > 52) finish(new Error(`Still loading after ${parts} parts: ${text}`));
        else load.click();
      } else if (text.includes('All keys loaded')) finish(new Error(text));
    };
    const observer = new MutationObserver(next);
    const deadline = window.setTimeout(() => finish(new Error(`List never reached cap: ${status.textContent}`)), 25_000);
    observer.observe(actions, { attributes: true, childList: true, characterData: true, subtree: true });
    next();
  }));
}
