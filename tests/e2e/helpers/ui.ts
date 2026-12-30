import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

export async function openView(page: Page, name: string, menu = 'View') {
  await page.getByRole('navigation', { name: 'Application menu' }).getByRole('button', { name: menu, exact: true }).click();
  await page.getByRole('menu', { name: menu, exact: true }).getByRole('menuitem', { name, exact: true }).click();
}

export async function addNote(page: Page) {
  await openView(page, 'New Note', 'File');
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
