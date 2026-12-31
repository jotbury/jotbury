import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Approved design (Wave 0, then step 4): the sidebar has a compose ("New page") row that starts a page from anywhere,
// Templates, Import, Trash and Settings are rows at its bottom, and the other utilities live in the workspace menu.

test('compose starts a page, and the utilities are in the sidebar and the workspace menu', async ({ page, request }) => {
  const user = await newUser(request);
  await loginViaUi(page, user);

  // The old bottom block is gone from the sidebar itself.
  await expect(page.locator('.sidebar-footer')).toHaveCount(0);

  // Compose creates a top-level page and opens it, ready for a title.
  await page.getByRole('button', { name: 'Compose' }).click();
  await expect(page.getByLabel('Page title')).toBeVisible();
  await expect(page.getByLabel('Page title')).toHaveValue('');

  // The labelled rows, with the same role rules (a new user owns their workspace).
  const sidebar = page.locator('.sidebar');
  const rows = ['Search pages (Cmd+K)', 'Notifications', 'Compose', 'New from template', 'Import', 'Trash', 'Workspace settings'];
  for (const name of rows) {
    await expect(sidebar.getByRole('button', { name, exact: true })).toBeVisible();
  }

  // The workspace menu holds the rest, and no longer the moved items.
  await page.locator('.ws-switcher-trigger').click();
  const menu = page.getByRole('menu', { name: 'Workspace menu' });
  for (const name of ['Members', 'Activity', 'Connections', 'API tokens', 'Email notifications', 'Log out']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  for (const name of ['New from template', 'Import', 'Trash', 'Workspace settings']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toHaveCount(0);
  }
  await expect(menu.getByRole('button', { name: /System|Light|Dark/ }).first()).toBeVisible();

  // Esc closes it and a chosen item closes it too.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.locator('.ws-switcher-trigger').click();
  await menu.getByRole('menuitem', { name: 'Activity', exact: true }).click();
  await expect(menu).toHaveCount(0);
  await page.reload();
  await sidebar.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Trash' })).toBeVisible();
});
