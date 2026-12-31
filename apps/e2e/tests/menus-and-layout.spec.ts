import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle, type TestUser } from '../helpers.ts';

// Database menus render in document.body. An outside-click check based on DOM containment treated a press on their items
// as "outside" and closed the menu before the click landed ("Delete view did nothing"). These tests press every item.
// They also pin the page column and the database gutter.

async function openProjects(page: Page, request: APIRequestContext): Promise<TestUser> {
  const user = await newUser(request);
  await loginViaUi(page, user);
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();
  return user;
}

const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });

async function openTabMenu(page: Page, view: string): Promise<void> {
  await page.getByRole('button', { name: `${view} view options` }).click();
  await expect(page.locator('.db-tab-menu')).toBeVisible();
}

test('every item of the view tab menu works, including rename and delete', async ({ page, request }) => {
  await openProjects(page, request);
  await page.getByRole('button', { name: 'Add view' }).click();
  await page.locator('.db-view-type-card', { hasText: 'Board' }).click();
  await page.getByRole('button', { name: 'Create view' }).click();
  await expect(tab(page, 'Board')).toHaveAttribute('aria-selected', 'true');

  await openTabMenu(page, 'Board');
  await page.getByRole('menuitem', { name: 'Rename view' }).click();
  const rename = page.getByLabel('Rename view');
  await rename.fill('Sprint board');
  await rename.press('Enter');
  await expect(tab(page, 'Sprint board')).toBeVisible();

  for (const name of ['Centre peek', 'Side peek']) {
    await openTabMenu(page, 'Sprint board');
    await page.getByRole('menuitemradio', { name }).click();
    await expect(page.locator('.db-tab-menu')).toHaveCount(0);
    await openTabMenu(page, 'Sprint board');
    await expect(page.getByRole('menuitemradio', { name })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');
    await expect(page.locator('.db-tab-menu')).toHaveCount(0);
  }

  // A second press on the trigger closes the menu instead of reopening it.
  await openTabMenu(page, 'Sprint board');
  await page.getByRole('button', { name: 'Sprint board view options' }).click();
  await expect(page.locator('.db-tab-menu')).toHaveCount(0);

  await openTabMenu(page, 'Sprint board');
  await page.getByRole('menuitem', { name: 'Delete view' }).click();
  await expect(tab(page, 'Sprint board')).toHaveCount(0);
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: 'Projects' }).first().click();
  await expect(tab(page, 'All projects')).toBeVisible();
  await expect(tab(page, 'Sprint board')).toHaveCount(0);

  await openTabMenu(page, 'All projects');
  await page.getByRole('menuitemcheckbox', { name: /Wrap cell text/ }).click();
  await openTabMenu(page, 'All projects');
  await expect(page.getByRole('menuitemcheckbox', { name: /Wrap cell text/ })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('menuitem', { name: /Freeze first column/ }).click();
  await openTabMenu(page, 'All projects');
  await page.getByRole('menuitem', { name: /Unfreeze columns/ }).click();
  await openTabMenu(page, 'All projects');
  await expect(page.getByRole('menuitem', { name: /Freeze first column/ })).toBeVisible();
});

test('filter, sort, group and property popover controls work and their buttons close them', async ({ page, request }) => {
  await openProjects(page, request);
  const toolbar = page.locator('.db-toolbar');
  const popover = page.locator('.db-popover');

  const filterButton = toolbar.getByRole('button', { name: 'Filter', exact: true });
  await filterButton.click();
  await popover.getByRole('button', { name: 'Add rule' }).click();
  await popover.getByRole('button', { name: 'Rule options' }).click();
  await popover.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(popover.getByLabel('Filter property')).toHaveCount(2);
  await popover.getByRole('button', { name: 'Remove filter' }).first().click();
  await expect(popover.getByLabel('Filter property')).toHaveCount(1);
  await popover.getByRole('button', { name: 'Add group' }).click();
  await popover.getByRole('button', { name: 'Group options' }).click();
  await popover.getByRole('menuitem', { name: 'Delete' }).click();
  await popover.getByRole('button', { name: 'Clear all' }).click();
  await expect(popover.getByText('No filters applied.')).toBeVisible();
  await filterButton.click();
  await expect(popover).toHaveCount(0);

  const sortButton = toolbar.getByRole('button', { name: /^Sort/ });
  await sortButton.click();
  await popover.getByRole('button', { name: 'Add sort' }).click();
  await popover.getByLabel('Sort direction').selectOption('desc');
  await expect(popover.getByLabel('Sort direction')).toHaveValue('desc');
  await popover.getByRole('button', { name: 'Remove sort' }).click();
  await expect(popover.getByText('Manual row order.')).toBeVisible();
  await sortButton.click();
  await expect(popover).toHaveCount(0);

  const groupButton = toolbar.getByRole('button', { name: 'Group', exact: true });
  await groupButton.click();
  await popover.getByLabel('Property').selectOption({ label: 'Status' });
  await expect(page.locator('.db-table-group-header').first()).toBeVisible();
  await popover.getByRole('button', { name: 'None', exact: true }).click();
  await expect(page.locator('.db-table-group-header')).toHaveCount(0);
  await groupButton.click();
  await expect(popover).toHaveCount(0);

  await toolbar.getByRole('button', { name: 'Properties', exact: true }).click();
  await popover.getByLabel('Priority').click();
  await expect(page.getByRole('columnheader', { name: 'Priority' })).toHaveCount(0);
  await popover.getByRole('button', { name: 'Close' }).click();
  await expect(popover).toHaveCount(0);
});

test('a picker nested in the bulk popover keeps it open, and the files popover can be closed', async ({ page, request }) => {
  const user = await openProjects(page, request);
  const headers = { authorization: `Bearer ${user.accessToken}` };

  await page.getByRole('checkbox', { name: 'Select Website refresh' }).check();
  await page.getByRole('button', { name: 'Set property' }).click();
  await page.locator('.db-bulk-prop-popover').getByRole('button', { name: 'Status', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Edit Status' });
  await picker.getByRole('button', { name: 'Paused', exact: true }).click();
  await expect(page.getByRole('gridcell').filter({ hasText: 'Paused' }).first()).toBeVisible();

  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const dbs = (await (await request.get(`/api/workspaces/${workspaces[0].id}/databases`, { headers })).json()) as Array<{ id: string; name: string }>;
  const projects = dbs.find((d) => d.name === 'Projects');
  if (!projects) throw new Error('Projects database not found');
  const added = await request.post(`/api/databases/${projects.id}/properties`, { headers, data: { name: 'Attachments', type: 'files' } });
  expect(added.ok(), await added.text()).toBeTruthy();
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: 'Projects' }).first().click();
  await tab(page, 'All projects').click();
  await page.getByRole('button', { name: 'Properties', exact: true }).click();
  const attachments = page.locator('.db-popover').getByLabel('Attachments');
  if (!(await attachments.isChecked())) await attachments.click();
  await page.keyboard.press('Escape');

  await page.locator('.db-files-cell').first().click();
  const files = page.getByRole('dialog', { name: 'Files for Attachments' });
  await expect(files).toBeVisible();
  await files.getByRole('button', { name: 'Close' }).click();
  await expect(files).toHaveCount(0);
});

async function leftEdge(page: Page, selector: string): Promise<number> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`no box for ${selector}`);
  return box.x;
}

test('text page shares one centred column, and full width widens it', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  await loginViaUi(page, user);
  const title = uniqueTitle('Column');
  await createPageViaUi(page, title);

  const main = await page.locator('.page-workspace-main').boundingBox();
  const body = await page.locator('.editor-body').boundingBox();
  if (!main || !body) throw new Error('no layout box');
  expect(Math.round(body.width)).toBe(720);
  expect(Math.abs(body.x - main.x - (main.x + main.width - body.x - body.width)), 'column is centred').toBeLessThanOrEqual(2);
  for (const selector of ['.page-title-input', '.page-hover-row', '.empty-chips', '.backlinks']) {
    if ((await page.locator(selector).count()) === 0) continue;
    expect(Math.abs((await leftEdge(page, selector)) - body.x), `${selector} starts on the column edge`).toBeLessThanOrEqual(2);
  }
  const row = await page.locator('.sidebar .page-row').first().boundingBox();
  expect(row?.height, 'sidebar row height').toBeLessThanOrEqual(30);

  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const pages = (await (await request.get(`/api/pages?workspaceId=${workspaces[0].id}&all=1`, { headers })).json()) as Array<{ id: string; title: string | null }>;
  const made = pages.find((p) => p.title === title);
  if (!made) throw new Error('page not found');
  const res = await request.patch(`/api/pages/${made.id}`, { headers, data: { fullWidth: true } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: title }).first().click();
  await expect.poll(async () => Math.round((await page.locator('.editor-body').boundingBox())?.width ?? 0)).toBeGreaterThan(720);
});

test('database title, tabs and first column share a narrow left gutter', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openProjects(page, request);
  const gutter = await leftEdge(page, '.db-title-icon');
  expect(gutter - (await leftEdge(page, '.db-root'))).toBeLessThanOrEqual(56);
  expect(Math.abs((await leftEdge(page, '.db-bar')) - gutter)).toBeLessThanOrEqual(2);
  expect(Math.abs((await leftEdge(page, '.db-table-th[data-col-id]')) - gutter)).toBeLessThanOrEqual(2);
});
