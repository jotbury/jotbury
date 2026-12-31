import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser } from '../helpers.ts';

// Database page: the description under the title, "Edited …" in the page bar, and the database "⋯" menu.

test('description saves and survives a reload; the menu locks, duplicates and trashes a database', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  await loginViaUi(page, user);
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();

  const description = page.getByRole('textbox', { name: 'Database description' });
  await page.getByRole('textbox', { name: 'Database title' }).hover();
  await description.fill('Everything we ship this quarter');
  await description.press('Enter');
  await expect(page.locator('.page-edited')).toHaveText(/Edited/);
  await page.reload();
  await expect(description).toHaveValue('Everything we ship this quarter');

  const openMenu = () => page.getByRole('button', { name: 'Page options' }).click();
  await openMenu();
  await page.getByRole('menuitem', { name: 'Lock database' }).click();
  await expect(description).toHaveCount(0);
  await expect(page.locator('.db-description')).toHaveText('Everything we ship this quarter');
  await expect(page.getByRole('button', { name: 'Add property' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add view' })).toHaveCount(0);

  await openMenu();
  await page.getByRole('menuitem', { name: 'Unlock database' }).click();
  await expect(page.getByRole('button', { name: 'Add property' })).toBeVisible();

  await openMenu();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByRole('textbox', { name: 'Database title' })).toHaveValue(/^Copy of /);
  await expect(page.getByText('Website refresh')).toBeVisible();

  await openMenu();
  await page.getByRole('menuitem', { name: 'Move to trash' }).click();
  await expect(page.getByRole('textbox', { name: 'Database title' })).toHaveCount(0);
});

test('the database menu copies the link, merges a CSV, exports and moves the database', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  await loginViaUi(page, user);
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();
  const openMenu = () => page.getByRole('button', { name: 'Page options' }).click();

  await openMenu();
  await page.getByRole('menuitem', { name: 'Copy link' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(page.url());

  await openMenu();
  await page.getByRole('menuitem', { name: 'Merge with CSV' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import CSV' });
  await dialog.getByLabel('Choose a CSV file').setInputFiles({
    name: 'rows.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Name\nMerged from a file\n'),
  });
  await dialog.locator('.db-btn-primary').click();
  await dialog.getByRole('button', { name: /Close|Done/ }).last().click();
  await expect(page.getByText('Merged from a file')).toBeVisible();

  await openMenu();
  const download = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: 'Export as CSV (.csv)' }).click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);

  await openMenu();
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
  await page.getByLabel('Destination').selectOption('private');
  await page.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(page.getByLabel('Destination')).toHaveCount(0);
  await page.reload();
  await openMenu();
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
  await expect(page.getByLabel('Destination')).toHaveValue('private');
});

async function startFromTemplate(page: Page) {
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();
}

test('an editor keeps working with the rows of a locked database, and is offered no structure change', async ({ page, request, browser }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await newUser(request, 'Lock Owner');
  const editor = await newUser(request, 'Lock Editor');
  const as = (u: typeof owner) => ({ Authorization: `Bearer ${u.accessToken}` });
  const [workspace] = await (await request.get('/api/workspaces', { headers: as(owner) })).json();
  expect((await request.post('/api/invites', { headers: as(owner), data: { workspaceId: workspace.id, email: editor.email, role: 'editor' } })).ok()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, editor);

  await loginViaUi(page, owner);
  await startFromTemplate(page);
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Lock database' }).click();
  await expect(page.getByRole('button', { name: 'Add property' })).toHaveCount(0);
  const url = page.url();

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const member = await context.newPage();
  await loginViaUi(member, editor);
  await member.goto(url);
  await expect(member.getByText('Website refresh')).toBeVisible();
  await expect(member.getByRole('button', { name: 'Add property' })).toHaveCount(0);
  await expect(member.getByRole('button', { name: 'Add view' })).toHaveCount(0);

  // add a row, name it, and find no "Add a property" in its panel
  await member.locator('.db-split-main').click();
  const panel = member.locator('.db-peek-panel');
  await panel.getByLabel('Page title').fill('Added by an editor');
  await panel.getByLabel('Page title').press('Enter');
  await expect(panel.getByRole('region', { name: 'Row properties' })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Add a property' })).toHaveCount(0);
  await panel.locator('.db-peek-props .db-cell-inner').first().click();
  await expect(member.getByPlaceholder('Search options…')).toBeVisible();
  await member.keyboard.press('Escape');
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(member.getByText('Added by an editor')).toBeVisible();
  await member.reload();
  await expect(member.getByText('Added by an editor')).toBeVisible();

  // options of a select cell can be picked, not created
  await member.locator('.db-table-row').filter({ hasText: 'Added by an editor' }).locator('.db-table-td').nth(1).click();
  const picker = member.locator('.db-select-popover');
  await expect(picker.getByPlaceholder('Search options…')).toBeVisible();
  await picker.getByPlaceholder('Search options…').fill('Brand new option');
  await expect(picker.getByRole('button', { name: /Create/ })).toHaveCount(0);
  await member.keyboard.press('Escape');

  // delete it again
  const added = member.locator('.db-table-row').filter({ hasText: 'Added by an editor' });
  await added.hover();
  await added.locator('.db-row-open-btn').click();
  await panel.getByRole('button', { name: 'Row options' }).click();
  await panel.getByRole('menuitem', { name: 'Delete row' }).click();
  await panel.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(member.getByText('Added by an editor')).toHaveCount(0);

  // the menu offers the row import and export, nothing that changes the database
  await member.getByRole('button', { name: 'Page options' }).click();
  for (const name of ['Duplicate', 'Lock database', 'Unlock database', 'Move to trash']) {
    await expect(member.getByRole('menuitem', { name })).toHaveCount(0);
  }
  await member.getByRole('menuitem', { name: 'Merge with CSV' }).click();
  const dialog = member.getByRole('dialog', { name: 'Import CSV' });
  await dialog.getByLabel('Choose a CSV file').setInputFiles({
    name: 'rows.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Name,Unknown column\nMerged by an editor,x\n'),
  });
  await expect(dialog.getByLabel('Mapping for Unknown column')).toHaveValue('');
  await expect(dialog.locator('optgroup[label="New property"]')).toHaveCount(0);
  await dialog.locator('.db-btn-primary').click();
  await dialog.getByRole('button', { name: /Close|Done/ }).last().click();
  await expect(member.getByText('Merged by an editor')).toBeVisible();

  // the toolbar's own import offers no new property either
  await member.getByRole('button', { name: 'More database actions' }).click();
  await member.getByRole('menuitem', { name: 'Import CSV' }).click();
  await dialog.getByLabel('Choose a CSV file').setInputFiles({ name: 'more.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Unknown column\nz,x\n') });
  await expect(dialog.getByLabel('Mapping for Unknown column')).toHaveValue('');
  await expect(dialog.locator('optgroup[label="New property"]')).toHaveCount(0);
  await context.close();
});

test('the database menu closes when Back or Forward shows another database', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  await loginViaUi(page, user);
  await startFromTemplate(page);
  const first = page.url();
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByRole('textbox', { name: 'Database title' })).toHaveValue(/^Copy of /);
  expect(page.url()).not.toBe(first);

  for (const go of [() => page.goBack(), () => page.goForward()]) {
    await page.getByRole('button', { name: 'Page options' }).click();
    await expect(page.getByRole('menuitem', { name: 'Move to trash' })).toBeVisible();
    await go();
    await expect(page.getByRole('menuitem')).toHaveCount(0);
  }
});
