import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser } from '../helpers.ts';
import { Desk, painted, tableTitles } from './big-database.ts';

// As in Notion: whoever changes the filter or the sorts of a view changes them for themselves, for as long as the page is
// open. "Reset" brings the saved ones back, "Save for everyone" saves them; every other setting is saved at once as before.

type Config = Record<string, unknown> & { filter?: unknown; sorts?: unknown };

/** Tasks a to e; a, c and e are Blue, b and d are Red. The view "Blue" shows the blue ones, and counts them. */
async function tasks(page: Page, desk: Desk, more: Config = {}) {
  const { id: db } = await desk.database('Tasks');
  const team = await desk.property(db, 'Team', 'text');
  for (const [i, title] of ['a', 'b', 'c', 'd', 'e'].entries()) await desk.row(db, title, { [team]: i % 2 ? 'Red' : 'Blue' });
  const filter = { propertyId: team, op: 'eq', value: 'Blue' };
  const view = await desk.view(db, 'Blue', 'table', { filter, footers: { [team]: 'count' }, ...more });
  const config = async () => (await desk.get<Array<{ id: string; config: Config }>>(`/databases/${db}/views`)).find((v) => v.id === view)!.config;
  const open = async (on = page) => {
    await on.getByRole('tab', { name: 'Blue' }).click();
    await expect(tableTitles(on)).toHaveText(['a', 'c', 'e']);
  };
  await desk.openInBrowser(page, 'Tasks');
  await open();
  return { db, team, filter, view, config, open };
}
const unsaved = (page: Page) => page.getByRole('group', { name: 'Unsaved filter and sorting' });
const calculations = (page: Page) => page.getByRole('row', { name: 'Column calculations' });

async function filterBy(page: Page, value: string) {
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('dialog', { name: 'Filter rows' }).getByRole('textbox').first().fill(value);
  await page.keyboard.press('Escape');
}
async function removeFilter(page: Page) {
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('dialog', { name: 'Filter rows' }).getByRole('button', { name: 'Remove filter' }).click();
  await page.keyboard.press('Escape');
}
async function sortDescending(page: Page) {
  await page.getByRole('columnheader', { name: 'Name' }).getByRole('button', { name: 'Name' }).click();
  await page.getByRole('menuitem', { name: 'Sort descending' }).click();
}

test('a filter that is taken away comes back with a reload, and with "Reset"', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { config, filter, open } = await tasks(page, desk);
  const saves: string[] = [];
  const addresses: string[] = [];
  page.on('request', (r) => {
    addresses.push(r.url());
    if (r.method() === 'PATCH' && r.url().includes('/api/views/')) saves.push(r.url());
  });
  await expect(unsaved(page)).toHaveCount(0);
  await expect(calculations(page)).toContainText('3');

  await removeFilter(page);
  await expect(tableTitles(page)).toHaveText(['a', 'b', 'c', 'd', 'e']);
  await expect(calculations(page)).toContainText('5');
  await expect(unsaved(page).getByRole('button')).toHaveText(['Reset', 'Save for everyone']);

  // With the keyboard, which goes on beside where the buttons were.
  await unsaved(page).getByRole('button', { name: 'Reset' }).press('Enter');
  await expect(tableTitles(page)).toHaveText(['a', 'c', 'e']);
  await expect(calculations(page)).toContainText('3');
  await expect(unsaved(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Filter', exact: true })).toBeFocused();

  await filterBy(page, 'Red');
  await expect(tableTitles(page)).toHaveText(['b', 'd']);
  await page.reload();
  await open();
  await expect(unsaved(page)).toHaveCount(0);
  expect((await config()).filter).toEqual(filter);
  expect(saves).toEqual([]);
  expect(addresses.filter((url) => /Red/.test(url)), 'what is filtered for is in no address').toEqual([]);
});

test('"Save for everyone" saves the filter and the sort: they are there after a reload', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { config, team } = await tasks(page, desk);
  await filterBy(page, 'Red');
  await sortDescending(page);
  await expect(tableTitles(page)).toHaveText(['d', 'b']);
  await unsaved(page).getByRole('button', { name: 'Save for everyone' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Filter', exact: true })).toBeFocused();
  const saved = await config();
  expect(JSON.stringify(saved.filter)).toContain('"Red"');
  expect(saved.sorts).toHaveLength(1);
  expect(saved.footers, 'the rest of the view is as it was').toEqual({ [team]: 'count' });
  await page.reload();
  await page.getByRole('tab', { name: 'Blue' }).click();
  await expect(tableTitles(page)).toHaveText(['d', 'b']);
  await expect(unsaved(page)).toHaveCount(0);
});

test('the buttons go when the filter is again what is saved', async ({ page, request }) => {
  const desk = await Desk.open(request);
  await tasks(page, desk);
  await filterBy(page, 'Red');
  await expect(unsaved(page)).toBeVisible();
  await filterBy(page, 'Blue');
  await expect(unsaved(page)).toHaveCount(0);
  await expect(tableTitles(page)).toHaveText(['a', 'c', 'e']);
});

test('nobody else sees an unsaved filter; somebody who may only read, or a locked database, has none', async ({ page, request, browser }) => {
  const desk = await Desk.open(request);
  const { open } = await tasks(page, desk);
  const join = async (role: string) => {
    const user = await newUser(request);
    await desk.post('/invites', { workspaceId: desk.workspaceId, email: user.email, role });
    await acceptWorkspaceInviteFromInbox(request, user);
    const theirs = await (await browser.newContext()).newPage();
    await loginViaUi(theirs, user);
    await theirs.goto(page.url());
    await open(theirs);
    return theirs;
  };
  await filterBy(page, 'Red');
  await expect(tableTitles(page)).toHaveText(['b', 'd']);
  const editor = await join('editor');
  await expect(unsaved(editor)).toHaveCount(0);

  const reader = await join('viewer');
  await reader.getByRole('button', { name: 'Filter', exact: true }).click();
  await expect(reader.getByRole('dialog', { name: 'Filter rows' })).toBeVisible(); // to read, not to change
  await expect(reader.getByRole('dialog', { name: 'Filter rows' }).getByRole('button', { name: /Add rule|Remove filter/ })).toHaveCount(0);
  await reader.keyboard.press('Escape');
  await expect(reader.locator('.db-table-new-row-btn')).toHaveCount(0);
  await expect(calculations(reader)).toContainText('3');

  // Locked while the filter is unsaved: the saved one counts, for the rows as well. Unlocked, the unsaved one is back.
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Lock database' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect(tableTitles(page)).toHaveText(['a', 'c', 'e']);
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Unlock database' }).click();
  await expect(unsaved(page)).toBeVisible();
  await expect(tableTitles(page)).toHaveText(['b', 'd']);
  await editor.context().close();
  await reader.context().close();
});

test('another setting that is saved, also while the page is left, does not carry the unsaved filter and sort', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { config, filter, team, open } = await tasks(page, desk);
  await filterBy(page, 'Red');
  await sortDescending(page);
  await expect(tableTitles(page)).toHaveText(['d', 'b']);

  const resize = async () => {
    const grip = page.getByRole('columnheader', { name: 'Team' }).locator('.db-col-resizer');
    await grip.hover();
    const { x, y } = (await grip.boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 5, { steps: 4 });
    await page.mouse.up();
  };
  const isSave = (r: { method(): string; url(): string }) => r.method() === 'PATCH' && r.url().includes('/api/views/');
  const answered = page.waitForResponse((r) => isSave(r.request()));
  await resize();
  await answered;
  await painted(page);
  const first = await config();
  expect(first).toMatchObject({ filter, footers: { [team]: 'count' } });
  expect(first.sorts).toBeUndefined();
  const width = (first.propertyWidths as Record<string, number>)[team];
  expect(width).toBeGreaterThan(0);
  // The answer has not taken the unsaved ones away either.
  await expect(tableTitles(page)).toHaveText(['d', 'b']);
  await expect(unsaved(page)).toBeVisible();

  const left = page.waitForRequest(isSave);
  await resize();
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide'))); // before the pause is over
  expect(Object.keys((await left).postDataJSON().merge)).not.toEqual(expect.arrayContaining(['filter']));
  await expect.poll(async () => ((await config()).propertyWidths as Record<string, number>)[team]).toBeGreaterThan(width);
  expect((await config()).filter).toEqual(filter);
  expect((await config()).sorts).toBeUndefined();
  await page.reload();
  await open();
});

test('"Save for everyone" keeps what somebody else has changed in the view meanwhile, and can be tried again after a failure', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { config, view } = await tasks(page, desk);
  await filterBy(page, 'Red');
  await expect(tableTitles(page)).toHaveText(['b', 'd']);
  await desk.patch(`/views/${view}`, { merge: { sorts: [{ propertyId: await titleOf(desk), direction: 'desc' }], wrapCells: true } });

  await page.route(`**/api/views/${view}`, (route) => route.fulfill({ status: 503, json: { error: 'try again in a moment' } }), { times: 1 });
  await unsaved(page).getByRole('button', { name: 'Save for everyone' }).click();
  await expect(page.getByRole('alert')).toContainText('try again in a moment');
  await expect(tableTitles(page)).toHaveText(['b', 'd']);

  await unsaved(page).getByRole('button', { name: 'Save for everyone' }).click();
  await expect(unsaved(page)).toHaveCount(0);
  await expect(tableTitles(page), 'the sort of the other person counts as well').toHaveText(['d', 'b']);
  const saved = await config();
  expect(saved.wrapCells).toBe(true);
  expect(saved.sorts).toHaveLength(1);
  expect(JSON.stringify(saved.filter)).toContain('"Red"');
});
async function titleOf(desk: Desk): Promise<string> {
  const [db] = await desk.get<Array<{ id: string }>>(`/workspaces/${desk.workspaceId}/databases`);
  return (await desk.get<{ properties: Array<{ id: string; type: string }> }>(`/databases/${db.id}`)).properties.find((p) => p.type === 'title')!.id;
}

test('each view keeps its unsaved filter while the page is open', async ({ page, request }) => {
  const desk = await Desk.open(request);
  await tasks(page, desk);
  await filterBy(page, 'Red');
  await expect(tableTitles(page)).toHaveText(['b', 'd']);
  await page.getByRole('tab').first().click();
  await expect(tableTitles(page)).toHaveText(['a', 'b', 'c', 'd', 'e']);
  await expect(unsaved(page)).toHaveCount(0);
  await sortDescending(page);
  await expect(tableTitles(page)).toHaveText(['e', 'd', 'c', 'b', 'a']);
  await page.getByRole('tab', { name: 'Blue' }).click();
  await expect(tableTitles(page)).toHaveText(['b', 'd']);
  await expect(unsaved(page)).toBeVisible();
  await page.getByRole('tab').first().click();
  await expect(tableTitles(page)).toHaveText(['e', 'd', 'c', 'b', 'a']);
});

test('search, "Load more" and a new row follow the unsaved filter and sort', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, team } = await tasks(page, desk);
  await desk.rows(db, { Team: team }, Array.from({ length: 120 }, (_, i) => [`t${100 + i}`, 'Red']));
  await filterBy(page, 'Red');
  await sortDescending(page);
  await expect(tableTitles(page).first()).toHaveText('t219');
  await expect(tableTitles(page)).toHaveCount(100);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(tableTitles(page)).toHaveCount(122);
  await expect(tableTitles(page).last()).toHaveText('b');

  const search = page.getByRole('searchbox', { name: 'Search within database' });
  await search.fill('t10');
  await expect(tableTitles(page)).toHaveCount(10);
  await expect(tableTitles(page).first()).toHaveText('t109');
  await search.fill('');
  await expect(tableTitles(page)).toHaveCount(100);

  const made = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/databases/${db}/rows`));
  await page.locator('.db-table-new-row-btn').click();
  const { id } = (await (await made).json()) as { id: string };
  expect((await desk.get<{ values: Record<string, unknown> }>(`/rows/${id}`)).values[team]).toBe('Red');
});

test('the columns of a board, their counts and the groups of a table follow the unsaved filter', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, filter } = await tasks(page, desk);
  const done = await desk.property(db, 'Done', 'checkbox');
  await desk.view(db, 'Board', 'board', { groupBy: { propertyId: done }, filter });
  await desk.view(db, 'Groups', 'table', { groupBy: { propertyId: done }, filter });
  await page.reload();
  await page.getByRole('tab', { name: 'Board' }).click();
  await expect(page.locator('.db-board-card')).toHaveCount(3);
  await removeFilter(page);
  await expect(page.locator('.db-board-card')).toHaveCount(5);
  await expect(page.locator('.db-board-col-count').filter({ hasText: '5' })).toHaveCount(1);

  await page.getByRole('tab', { name: 'Groups' }).click();
  await expect(tableTitles(page)).toHaveCount(3);
  await removeFilter(page);
  await expect(tableTitles(page)).toHaveCount(5);
  await expect(page.locator('.db-table-group-header').filter({ hasText: '5' })).toHaveCount(1);
});

test('"Remove sort" with an unsaved sort changes the order of the rows and not the saved view', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { config, filter } = await tasks(page, desk);
  await sortDescending(page);
  await expect(tableTitles(page)).toHaveText(['e', 'c', 'a']);
  const row = (title: string) => page.locator('.db-table-data-row').filter({ has: page.getByRole('checkbox', { name: `Select ${title}`, exact: true }) });
  await row('e').hover();
  await row('e').locator('.db-row-drag-handle').dragTo(row('a').locator('[data-cell$="-0"]'));
  const question = page.getByRole('dialog', { name: 'Remove the sort?' });
  await expect(question).toContainText('The sort is removed only for you');
  await question.getByRole('button', { name: 'Remove sort' }).click();
  await expect(question).toHaveCount(0);
  await expect(tableTitles(page)).toHaveText(['c', 'a', 'e']);
  await expect(unsaved(page)).toHaveCount(0);
  expect((await config()).filter).toEqual(filter);
  expect((await config()).sorts).toBeUndefined();
});

test('"+ New" stands directly below the last row and above the calculations, also for the Tab key', async ({ page, request }) => {
  const desk = await Desk.open(request);
  await tasks(page, desk, { frozenColumns: 1 });
  const top = async (selector: string) => (await page.locator(selector).last().boundingBox())!;
  const [last, add, calc] = [await top('.db-table-data-row'), await top('.db-table-footer'), await top('.db-table-footer-calc')];
  expect(Math.abs(add.y - (last.y + last.height))).toBeLessThanOrEqual(1);
  expect(Math.abs(calc.y - (add.y + add.height))).toBeLessThanOrEqual(1);
  await page.locator('.db-table-new-row-btn').focus();
  await page.keyboard.press('Tab');
  await expect(calculations(page).locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.db-table-new-row-btn')).toBeFocused();
});
