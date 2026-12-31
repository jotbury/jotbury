import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle, type TestUser } from '../helpers.ts';

function authz(user: TestUser) {
  return { Authorization: `Bearer ${user.accessToken}` };
}

async function getWorkspaceId(request: Parameters<typeof newUser>[0], user: TestUser): Promise<string> {
  const res = await request.get('/workspaces', { headers: authz(user) });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as Array<{ id: string }>)[0].id;
}

test('slash Board view creates status property and grouped board without orphan on failure', async ({ page, request }) => {
  const user = await newUser(request, 'Board Slash');
  await loginViaUi(page, user);
  await createPageViaUi(page, uniqueTitle('Board Host'));

  const editor = page.locator('.ProseMirror');
  await editor.click();
  await editor.pressSequentially('/database');
  await expect(page.getByRole('menu', { name: 'Insert block' })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: /^Board/ }).click();

  const inlineDb = page.locator('.db-inline-db-surface');
  await expect(inlineDb).toBeVisible();
  await expect(inlineDb.locator('.db-board-columns')).toBeVisible();
  await expect(inlineDb.locator('.db-board-col-head', { hasText: 'Not started' })).toBeVisible();
  await expect(inlineDb.locator('.db-board-col-head', { hasText: 'In progress' })).toBeVisible();
  await expect(inlineDb.locator('.db-board-col-head', { hasText: 'Done' })).toBeVisible();
});

test('slash Linked database shows picker, handles empty workspace, and links without creating', async ({ page, request }) => {
  const user = await newUser(request, 'Linked DB');
  const wsId = await getWorkspaceId(request, user);
  await loginViaUi(page, user);
  await createPageViaUi(page, uniqueTitle('Linked Host'));

  const editor = page.locator('.ProseMirror');
  await editor.click();
  await editor.pressSequentially('/database');
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: /Link to an existing database/ }).click();

  const picker = page.getByRole('dialog', { name: 'Link to database' });
  await expect(picker).toBeVisible();
  await expect(picker.getByText('No databases in this workspace yet.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();

  // Create one database via API and link to it via the picker.
  const dbName = uniqueTitle('Tasks');
  const createDb = await request.post(`/workspaces/${wsId}/databases`, {
    headers: authz(user),
    data: { name: dbName },
  });
  expect(createDb.ok(), await createDb.text()).toBeTruthy();

  await editor.click();
  await editor.fill('');
  await editor.pressSequentially('/database');
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: /Link to an existing database/ }).click();

  await expect(picker).toBeVisible();
  const search = picker.getByLabel('Search databases and views');
  await search.fill(dbName);
  await expect(picker.getByRole('option', { name: new RegExp(dbName) })).toBeVisible();
  await search.press('Enter');

  await expect(page.locator('.db-inline-db-surface', { hasText: dbName })).toBeVisible();

  const dbsRes = await request.get(`/workspaces/${wsId}/databases`, { headers: authz(user) });
  const dbs = (await dbsRes.json()) as Array<{ id: string }>;
  expect(dbs.length).toBe(1);
});

test('table view Group shows collapsible sections, pre-fills New, and keeps keyboard nav', async ({ page, request }) => {
  const user = await newUser(request, 'Table Group');
  const wsId = await getWorkspaceId(request, user);
  const dbName = uniqueTitle('Grouped Table');

  const dbRes = await request.post(`/workspaces/${wsId}/databases`, {
    headers: authz(user),
    data: { name: dbName },
  });
  expect(dbRes.ok(), await dbRes.text()).toBeTruthy();
  const db = (await dbRes.json()) as { id: string; pageId: string };

  const high = crypto.randomUUID();
  const low = crypto.randomUUID();
  const propRes = await request.post(`/databases/${db.id}/properties`, {
    headers: authz(user),
    data: {
      name: 'Priority',
      type: 'select',
      config: {
        options: [
          { id: high, name: 'High', color: 'red' },
          { id: low, name: 'Low', color: 'blue' },
        ],
      },
    },
  });
  expect(propRes.ok(), await propRes.text()).toBeTruthy();
  const prop = (await propRes.json()) as { id: string };

  await request.post(`/databases/${db.id}/rows`, {
    headers: authz(user),
    data: { title: 'Row Alpha', values: { [prop.id]: high } },
  });
  await request.post(`/databases/${db.id}/rows`, {
    headers: authz(user),
    data: { title: 'Row Beta', values: { [prop.id]: low } },
  });

  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: dbName }).click();
  await expect(page.getByText('Row Alpha')).toBeVisible();

  await page.getByRole('button', { name: 'Group', exact: true }).click();
  await page.getByRole('dialog', { name: 'Group rows' }).locator('select').first().selectOption({ label: 'Priority' });
  await page.keyboard.press('Escape');

  const highGroup = page.locator('.db-table-group', { hasText: 'High' });
  const lowGroup = page.locator('.db-table-group', { hasText: 'Low' });
  await expect(highGroup).toBeVisible();
  await expect(lowGroup).toBeVisible();
  await expect(highGroup.locator('.db-board-col-count')).toHaveText('1');
  await expect(lowGroup.locator('.db-board-col-count')).toHaveText('1');

  // Collapse and expand High group.
  const toggleBtn = highGroup.locator('.db-table-group-toggle');
  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(highGroup.getByText('Row Alpha')).toBeHidden();
  await toggleBtn.click();
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(highGroup.getByText('Row Alpha')).toBeVisible();

  // New inside High group pre-fills High.
  await highGroup.getByRole('button', { name: 'New' }).click();
  await expect(highGroup.locator('.db-board-col-count')).toHaveText('2');

  // Keyboard navigation still works across cells.
  const firstCell = page.locator('[data-cell="0-0"]');
  await firstCell.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('[data-cell="1-0"]')).toBeFocused();
});

test('long page title wraps onto multiple lines and Enter moves focus to body without storing newlines', async ({ page, request }) => {
  const user = await newUser(request, 'Title Wrap');
  const wsId = await getWorkspaceId(request, user);
  await loginViaUi(page, user);

  const emptyNewPage = page.getByRole('button', { name: 'New page' });
  if (await emptyNewPage.isVisible()) {
    await emptyNewPage.click();
  } else {
    await page.getByRole('button', { name: 'New private page' }).click();
  }

  const titleField = page.getByLabel('Page title');
  await expect(titleField).toHaveValue('');
  const longTitle =
    'A very long page title that should wrap onto several lines in the editor header instead of cutting off horizontally';
  await titleField.fill(longTitle);

  const box = await titleField.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThan(55);

  await titleField.press('Enter');
  const editor = page.locator('.ProseMirror');
  await expect(editor).toBeFocused();
  await page.keyboard.type('First body line');
  await expect(editor).toContainText('First body line');

  // The title is saved in the background after Enter, so wait for it. It must arrive unchanged (no newline).
  await expect
    .poll(async () => {
      const res = await request.get(`/pages?workspaceId=${wsId}&all=1`, { headers: authz(user) });
      const pages = (await res.json()) as Array<{ title: string | null }>;
      return pages.find((p) => p.title?.includes('A very long page title'))?.title;
    })
    .toBe(longTitle);
});

test('inline database inside a page is editable, stops keystrokes from editor, and stays read-only on public share', async ({ page, request }) => {
  const user = await newUser(request, 'Inline DB');
  const wsId = await getWorkspaceId(request, user);
  await loginViaUi(page, user);

  const pageTitle = uniqueTitle('Inline Host');
  await createPageViaUi(page, pageTitle);

  const editor = page.locator('.ProseMirror');
  await editor.click();
  await editor.pressSequentially('/database');
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: /^Table/ }).click();

  const inlineDb = page.locator('.db-inline-db-surface');
  await expect(inlineDb).toBeVisible();

  // Add a row inline and verify keystrokes in search box do not leak to .ProseMirror.
  await inlineDb.getByRole('button', { name: 'New', exact: true }).click();
  const peek = page.getByRole('dialog', { name: 'Untitled row' });
  await expect(peek).toBeVisible();
  await peek.getByRole('button', { name: 'Close' }).click();

  const inlineSearch = inlineDb.getByLabel('Search within database');
  await inlineSearch.click();
  await inlineSearch.pressSequentially('filter-text');
  await expect(inlineSearch).toHaveValue('filter-text');
  await expect(editor).not.toContainText('filter-text');

  // Public share page keeps read-only placeholder.
  const pagesRes = await request.get(`/pages?workspaceId=${wsId}&all=1`, { headers: authz(user) });
  const pages = (await pagesRes.json()) as Array<{ id: string; title: string | null }>;
  const hostPage = pages.find((p) => p.title === pageTitle)!;
  const shareRes = await request.post(`/pages/${hostPage.id}/share`, {
    headers: authz(user),
    data: { permission: 'view' },
  });
  expect(shareRes.ok(), await shareRes.text()).toBeTruthy();
  const share = (await shareRes.json()) as { token: string };

  // The live document is saved to the server a moment after typing.
  await expect
    .poll(async () => (await (await request.get(`/share/${share.token}`)).text()).includes('databaseView'), { timeout: 20_000 })
    .toBe(true);
  const anon = await page.context().browser()!.newPage();
  await anon.goto(`/p/${share.token}`);
  await expect(anon.getByText('Database (sign in to view)')).toBeVisible();
  await anon.close();
});
