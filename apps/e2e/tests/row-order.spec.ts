import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser } from '../helpers.ts';
import { openDocPage, paragraph } from './editor-helpers.ts';

// The manual order of rows and view tabs, dragged with a real mouse in databases larger than what the table loads at
// first (100 rows): what the person sees, what the server stores, and what a reload shows are the same list.

const names = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Row ${from + i}`);
/** The list with one item moved directly after or before another. */
function moved(list: string[], item: string, side: 'after' | 'before', anchor: string): string[] {
  const rest = list.filter((x) => x !== item);
  rest.splice(rest.indexOf(anchor) + (side === 'after' ? 1 : 0), 0, item);
  return rest;
}

async function openDatabase(page: Page, request: APIRequestContext, rowCount: number, views: string[] = []) {
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Long list' } })).json()) as { id: string };
  if (rowCount > 0) {
    const { properties } = (await (await request.get(`/api/databases/${db.id}`, { headers })).json()) as { properties: Array<{ id: string }> };
    const csv = ['Name', ...names(1, rowCount)].join('\n');
    const imported = await request.post(`/api/databases/${db.id}/import.csv`, { headers, data: { csv, mapping: { Name: properties[0].id } } });
    expect(imported.ok(), await imported.text()).toBeTruthy();
  }
  for (const name of views) {
    expect((await request.post(`/api/databases/${db.id}/views`, { headers, data: { name, type: 'table', config: { v: 1 } } })).ok()).toBeTruthy();
  }
  /** Every row the server has, in its order. */
  const stored = async () => {
    const titles: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await request.get(`/api/databases/${db.id}/rows?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { headers });
      const list = (await res.json()) as { items: Array<{ title: string }>; nextCursor: string | null };
      titles.push(...list.items.map((r) => r.title));
      cursor = list.nextCursor;
    } while (cursor);
    return titles;
  };
  await loginViaUi(page, user);
  const open = () => page.locator('.sidebar .page-name', { hasText: 'Long list' }).first().click();
  await open();
  return { stored, open, headers, databaseId: db.id };
}

const rows = (page: Page) => page.locator('.db-table-data-row');
const row = (page: Page, title: string) => rows(page).filter({ has: page.getByRole('checkbox', { name: `Select ${title}`, exact: true }) });
/** The titles in the order they are on the page. */
const shown = (page: Page) =>
  page.locator('.db-table-data-row .db-row-checkbox').evaluateAll((boxes) => boxes.map((box) => box.getAttribute('aria-label')!.replace('Select ', '')));
/** Drag a row by its handle onto another row. */
async function drop(page: Page, title: string, target: string) {
  const handle = row(page, title).locator('.db-row-drag-handle');
  const cell = row(page, target).locator('[data-cell$="-0"]');
  await handle.hover();
  const { x, y } = (await handle.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(x + 12, y + 12, { steps: 3 }); // the drag starts before anything scrolls: it takes the row under the mouse
  await cell.hover();
  await cell.hover({ position: { x: 14, y: 14 } }); // a browser tells a row it is dragged over when the mouse moves inside it
  await expect(row(page, target)).toHaveClass(/is-drag-over/);
  await page.mouse.up();
}
/** The same in a view without a sort, once the server has answered. */
async function drag(page: Page, title: string, target: string) {
  const answered = page.waitForResponse((r) => r.url().endsWith('/rows/reorder') && r.request().method() === 'POST');
  await drop(page, title, target);
  expect((await answered).status()).toBe(200);
}
async function loadMore(page: Page, count: number) {
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(rows(page)).toHaveCount(count);
}

test('rows dragged in a list of 150 land where they are dropped, and the rows not loaded yet stay where they are', async ({ page, request }) => {
  const { stored, open } = await openDatabase(page, request, 150);
  await expect(rows(page)).toHaveCount(100);
  let order = names(1, 150);

  await drag(page, 'Row 3', 'Row 9'); // down: after it
  order = moved(order, 'Row 3', 'after', 'Row 9');
  expect(await shown(page)).toEqual(order.slice(0, 100));
  expect(await stored()).toEqual(order);

  await drag(page, 'Row 100', 'Row 95'); // up: before it, at the end of what is loaded
  order = moved(order, 'Row 100', 'before', 'Row 95');
  await drag(page, 'Row 12', 'Row 1'); // up, to the very top
  order = moved(order, 'Row 12', 'before', 'Row 1');
  expect(await stored()).toEqual(order);

  await loadMore(page, 150);
  expect(await shown(page)).toEqual(order);
  await drag(page, 'Row 144', 'Row 149');
  order = moved(order, 'Row 144', 'after', 'Row 149');
  expect(await stored()).toEqual(order);

  await page.reload();
  await open();
  await expect(rows(page)).toHaveCount(100);
  expect(await shown(page)).toEqual(order.slice(0, 100));
});

test('a row dragged while a search hides others moves next to the row it is dropped on, and hides none', async ({ page, request }) => {
  const { stored } = await openDatabase(page, request, 40);
  await expect(rows(page)).toHaveCount(40);
  const search = page.getByRole('searchbox', { name: 'Search within database' });
  await search.fill('Row 1');
  await expect(rows(page)).toHaveCount(11); // 1 and 10 to 19
  await drag(page, 'Row 1', 'Row 15');
  const order = moved(names(1, 40), 'Row 1', 'after', 'Row 15');
  expect(await stored()).toEqual(order);
  await search.fill('');
  await expect(rows(page)).toHaveCount(40);
  expect(await shown(page)).toEqual(order);
});

test('a new row is shown once, last, while "Load more" brings the rows before it', async ({ page, request }) => {
  const { stored } = await openDatabase(page, request, 230);
  await expect(rows(page)).toHaveCount(100);
  await page.locator('.db-table-new-row-btn').click();
  await expect(rows(page)).toHaveCount(101);
  await expect.poll(async () => (await stored()).length).toBe(231);

  await loadMore(page, 201);
  expect(await shown(page)).toEqual([...names(1, 200), 'Untitled']);
  await loadMore(page, 231);
  expect(await shown(page)).toEqual([...names(1, 230), 'Untitled']);
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
});

test('a duplicate lands directly under its row in a list of 150', async ({ page, request }) => {
  const { stored } = await openDatabase(page, request, 150);
  await expect(rows(page)).toHaveCount(100);
  const at = 100; // the last row loaded: its copy also comes with the next page
  await row(page, `Row ${at}`).scrollIntoViewIfNeeded();
  await row(page, `Row ${at}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(rows(page)).toHaveCount(101);
  const order = await stored();
  expect(order).toHaveLength(151);
  expect([...order.slice(0, at), ...order.slice(at + 1)]).toEqual(names(1, 150));
  await loadMore(page, 151);
  expect(await shown(page)).toEqual(order);
});

test('view tabs stay where they are dropped', async ({ page, request }) => {
  const { open } = await openDatabase(page, request, 0, ['b', 'C', 'd', 'E', 'f']);
  const tabs = page.getByRole('tablist', { name: 'Database views' }).getByRole('tab');
  let order = ['All', 'b', 'C', 'd', 'E', 'f'];
  await expect(tabs).toHaveText(order);
  for (const [tab, target, side] of [['All', 'd', 'after'], ['f', 'b', 'before'], ['C', 'E', 'after'], ['E', 'f', 'before'], ['b', 'All', 'after']] as const) {
    const answered = page.waitForResponse((r) => r.url().endsWith('/views/reorder'));
    await tabs.getByText(tab, { exact: true }).dragTo(tabs.getByText(target, { exact: true }));
    expect((await answered).status()).toBe(200);
    order = moved(order, tab, side, target);
    await expect(tabs).toHaveText(order);
  }
  await page.reload();
  await open();
  await expect(tabs).toHaveText(order);
});

type Opened = Awaited<ReturnType<typeof openDatabase>>;
/** Adds a view sorted by the name, from Z to A. */
async function sortedView(request: APIRequestContext, { headers, databaseId }: Pick<Opened, 'headers' | 'databaseId'>) {
  const { properties } = (await (await request.get(`/api/databases/${databaseId}`, { headers })).json()) as { properties: Array<{ id: string }> };
  const sortBy = (direction: string) => [{ propertyId: properties[0].id, direction }];
  const made = await request.post(`/api/databases/${databaseId}/views`, {
    headers, data: { name: 'Sorted', type: 'table', config: { v: 1, wrapCells: true, sorts: sortBy('desc') } },
  });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = (await made.json()) as { id: string };
  const config = async () => ((await (await request.get(`/api/databases/${databaseId}/views`, { headers })).json()) as Array<{ id: string; config: unknown }>).find((v) => v.id === id)!.config;
  return { id, sortBy, config };
}
const question = (page: Page) => page.getByRole('dialog', { name: 'Remove the sort?' });
/** The button above the table, which counts what the view is sorted by. */
const expectSorted = (page: Page, sorted: boolean) =>
  expect(page.getByRole('button', { name: /^Sort( \(1\))?$/ })).toHaveAccessibleName(sorted ? 'Sort (1)' : 'Sort');

test('a row dropped in a sorted view: "Keep sort" changes nothing, "Remove sort" keeps the order of all rows with the row where it was dropped', async ({ page, request }) => {
  const opened = await openDatabase(page, request, 230);
  const view = await sortedView(request, opened);
  const { stored, open } = opened;
  await page.reload();
  await open();
  await page.getByRole('tab', { name: 'Sorted' }).click();
  await expectSorted(page, true);
  await expect(rows(page)).toHaveCount(100);
  await loadMore(page, 200);
  const before = await shown(page);
  const [moving, target] = [before[3], before[120]];
  expect(before).not.toEqual(names(1, 200));

  for (const no of [
    () => question(page).getByRole('button', { name: 'Keep sort' }).click(),
    () => question(page).getByRole('button', { name: 'Close' }).click(),
    () => page.keyboard.press('Escape'),
    () => page.mouse.click(5, 5), // beside the dialog
  ]) {
    await drop(page, moving, target);
    await expect(question(page)).toBeVisible();
    await no();
    await expect(question(page)).toHaveCount(0);
    expect(await shown(page)).toEqual(before);
  }
  expect(await stored()).toEqual(names(1, 230));
  expect(await view.config()).toEqual({ v: 1, wrapCells: true, sorts: view.sortBy('desc') });

  await drop(page, moving, target);
  await question(page).getByRole('button', { name: 'Remove sort' }).click();
  await expect(question(page)).toHaveCount(0);
  await expectSorted(page, false);
  const after = moved(before, moving, 'after', target);
  expect(await shown(page)).toEqual(after); // as many rows as before, although only 100 are loaded at first
  expect(await view.config()).toEqual({ v: 1, wrapCells: true });
  const all = await stored();
  expect(all.slice(0, 200)).toEqual(after);
  expect(all).toHaveLength(230);

  await loadMore(page, 230);
  expect(await shown(page)).toEqual(all);
  await drag(page, target, moving); // without a sort a row moves at once
  await page.reload();
  await open();
  await page.getByRole('tab', { name: 'Sorted' }).click();
  await expect(rows(page)).toHaveCount(100);
  expect(await shown(page)).toEqual((await stored()).slice(0, 100));
});

test('"Remove sort" waits for settings that are still being saved, and changes nothing when somebody else has set another one', async ({ page, request }) => {
  const opened = await openDatabase(page, request, 12);
  const view = await sortedView(request, opened);
  await page.reload();
  await opened.open();
  await page.getByRole('tab', { name: 'Sorted' }).click();
  await expect(rows(page).first()).toContainText('Row 9');

  // Somebody else turns the sort around while the question is open.
  await drop(page, 'Row 9', 'Row 7');
  await expect(question(page)).toBeVisible();
  const other = await request.patch(`/api/views/${view.id}`, { headers: opened.headers, data: { config: { v: 1, sorts: view.sortBy('asc') } } });
  expect(other.ok()).toBeTruthy();
  await question(page).getByRole('button', { name: 'Remove sort' }).click();
  await expect(page.getByRole('alert')).toContainText('somebody else has changed the sort of this view');
  await expect(question(page)).toHaveCount(0);
  await expect(rows(page).first()).toContainText('Row 1');
  expect(await opened.stored()).toEqual(names(1, 12));
  expect(await view.config()).toEqual({ v: 1, sorts: view.sortBy('asc') });

  // The person changes another setting, and the server takes its time.
  let arrived = false;
  await page.route(`**/api/views/${view.id}`, async (route) => {
    arrived = true;
    await new Promise((go) => setTimeout(go, 1500));
    await route.continue();
  });
  await page.getByRole('columnheader', { name: 'Name' }).getByRole('button', { name: 'Name' }).click();
  await page.getByRole('menuitemcheckbox', { name: /Wrap cell text/ }).click();
  await expect.poll(() => arrived).toBe(true);
  await drop(page, 'Row 1', 'Row 3');
  await question(page).getByRole('button', { name: 'Remove sort' }).click();
  // It is too late for a no now, so nothing says that it was one.
  for (const button of ['Close', 'Keep sort', 'Removing…']) await expect(question(page).getByRole('button', { name: button })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.mouse.click(5, 5);
  await expect(question(page)).toBeVisible();
  await expect(question(page)).toHaveCount(0);
  await expectSorted(page, false);
  expect(await view.config()).toEqual({ v: 1, wrapCells: true });
  expect(await opened.stored()).toEqual(await shown(page));
});

test('when the sort cannot be removed, the person reads why and the rows stay where they were', async ({ page, request, browser }) => {
  const opened = await openDatabase(page, request, 5);
  const view = await sortedView(request, opened);
  const { headers, databaseId } = opened;
  const [{ id: workspaceId }] = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const editor = await newUser(request);
  expect((await request.post('/api/invites', { headers, data: { workspaceId, email: editor.email, role: 'editor' } })).ok()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, editor);
  const { items } = (await (await request.get(`/api/databases/${databaseId}/rows`, { headers })).json()) as { items: Array<{ id: string; title: string }> };
  const { pageId } = (await (await request.get(`/api/databases/${databaseId}`, { headers })).json()) as { pageId: string };
  const lock = async (id: string, locked: boolean) => expect((await request.patch(`/api/pages/${id}`, { headers, data: { locked } })).ok()).toBeTruthy();

  const context = await browser.newContext();
  const theirs = await context.newPage();
  await loginViaUi(theirs, editor);
  await theirs.goto(page.url());
  await theirs.getByRole('tab', { name: 'Sorted' }).click();
  const before = names(1, 5).reverse();
  await expect.poll(() => shown(theirs)).toEqual(before);
  /** Drops the first row lower down, and says yes once `meanwhile` has happened. */
  const refused = async (meanwhile: () => Promise<unknown>, why: string) => {
    await drop(theirs, 'Row 5', 'Row 2');
    await expect(question(theirs)).toBeVisible();
    await meanwhile();
    await question(theirs).getByRole('button', { name: 'Remove sort' }).click();
    await expect(theirs.getByRole('alert')).toContainText(why);
    await expect(question(theirs)).toHaveCount(0);
    expect(await shown(theirs)).toEqual(before);
    await expectSorted(theirs, true);
  };
  const row3 = items.find((r) => r.title === 'Row 3')!.id;
  await refused(() => lock(row3, true), 'The sort could not be removed: this view has rows you cannot change.');
  await lock(row3, false);
  await refused(() => context.setOffline(true), 'No connection to Jotbury: the sort may still be there. Try again when you are online.');
  await context.setOffline(false);
  await refused(() => lock(pageId, true), 'database is locked');
  expect(await opened.stored()).toEqual(names(1, 5));
  expect(await view.config()).toEqual({ v: 1, wrapCells: true, sorts: view.sortBy('desc') });
  await context.close();
});

test('in a locked database the rows of a sorted view cannot be dragged, those of another view still can', async ({ page, request }) => {
  const opened = await openDatabase(page, request, 5);
  await sortedView(request, opened);
  const { pageId } = (await (await request.get(`/api/databases/${opened.databaseId}`, { headers: opened.headers })).json()) as { pageId: string };
  expect((await request.patch(`/api/pages/${pageId}`, { headers: opened.headers, data: { locked: true } })).ok()).toBeTruthy();
  await page.reload();
  await opened.open();
  await expect(rows(page)).toHaveCount(5);
  await drag(page, 'Row 1', 'Row 3');
  await page.getByRole('tab', { name: 'Sorted' }).click();
  await expect(rows(page).first()).toContainText('Row 5');
  await expect(rows(page)).toHaveCount(5);
  await expect(page.locator('.db-row-drag-handle')).toHaveCount(0);
  await expect(page.locator('.db-table-data-row[draggable="true"]')).toHaveCount(0);
});

test('a database inside a page asks as well, and Enter says yes', async ({ page, request }) => {
  const { user, editor } = await openDocPage(page, request, [paragraph('above'), paragraph('below')]);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const [workspace] = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspace.id}/databases`, { headers, data: { name: 'Inside' } })).json()) as { id: string };
  for (const title of ['a', 'b', 'c', 'd']) expect((await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title } })).ok()).toBeTruthy();
  const view = await sortedView(request, { headers, databaseId: db.id });
  await editor.evaluate((el, attrs) => {
    (el as unknown as { editor: { commands: { insertContentAt: (at: number, node: unknown) => void } } }).editor.commands.insertContentAt(7, { type: 'databaseView', attrs });
  }, { databaseId: db.id, viewId: view.id });
  await expect(rows(page)).toHaveCount(4);
  expect(await shown(page)).toEqual(['d', 'c', 'b', 'a']);
  await drop(page, 'a', 'c');
  await expect(question(page).getByRole('button', { name: 'Remove sort' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(question(page)).toHaveCount(0);
  expect(await shown(page)).toEqual(['d', 'a', 'c', 'b']);
  expect(await view.config()).toEqual({ v: 1, wrapCells: true });
  await expect(editor.getByText('above')).toBeVisible();
  await expect(editor.getByText('below')).toBeVisible();
});
