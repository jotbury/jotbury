import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { Desk, painted, tableTitles } from './big-database.ts';

// Audit 2026-12-22: a new row in a filtered view was made without the values the filter asks for, so it was gone after a
// reload. It now gets them, and the values a person gives themselves (the column of a board) stay as they are.

async function tasks(desk: Desk) {
  const db = await desk.database('Tasks');
  const done = await desk.property(db.id, 'Done', 'checkbox');
  const team = await desk.property(db.id, 'Team', 'text');
  await desk.rows(db.id, { Done: done, Team: team }, Array.from({ length: 900 }, (_, i) => [`Task ${i + 1}`, i % 30 === 0 ? 'true' : 'false', i % 2 === 0 ? 'Blue' : 'Red']));
  const [soon, later] = [randomUUID(), randomUUID()];
  const stage = await desk.property(db.id, 'Stage', 'select', { options: [{ id: soon, name: 'Soon', color: 'gray' }, { id: later, name: 'Later', color: 'gray' }] });
  return { db: db.id, done, team, stage, soon, filter: { and: [{ propertyId: done, op: 'eq', value: true }, { propertyId: team, op: 'eq', value: 'Blue' }] } };
}

test('a new row in a filtered table is still there after a reload', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, filter } = await tasks(desk);
  await desk.view(db, 'Blue and done', 'table', { filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Blue and done' }).click();
  await expect(tableTitles(page)).toHaveCount(30);
  const made = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/databases/${db}/rows`));
  await page.locator('.db-table-new-row-btn').click();
  const { id } = (await (await made).json()) as { id: string };
  const row = page.locator(`[data-row-id="${id}"]`);
  await expect(row.getByText('Blue')).toBeVisible();
  await expect(row.getByRole('checkbox', { name: 'Done' })).toBeChecked();
  await page.reload();
  await page.getByRole('tab', { name: 'Blue and done' }).click();
  await expect(tableTitles(page)).toHaveCount(31);
  await expect(row.getByText('Blue')).toBeVisible();
});

test('a new card gets the value of its column and those of the filter', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, done, team, stage, soon, filter } = await tasks(desk);
  await desk.view(db, 'Board', 'board', { groupBy: { propertyId: stage }, filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Board' }).click();
  const column = page.locator('.db-board-col').filter({ has: page.locator('.db-board-col-head').filter({ hasText: 'Soon' }) });
  await expect(column.locator('.db-board-col-count')).toHaveText('0');
  const made = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/databases/${db}/rows`));
  await column.getByRole('button', { name: 'New' }).click();
  const { id } = (await (await made).json()) as { id: string };
  const { values } = await desk.get<{ values: Record<string, unknown> }>(`/rows/${id}`);
  expect([values[stage], values[done], values[team]]).toEqual([soon, true, 'Blue']);
  await page.reload();
  await page.getByRole('tab', { name: 'Board' }).click();
  await expect(column.locator('.db-board-col-count')).toHaveText('1');
});

// Backlog 129: with "contains", "is not empty" or an "or" nobody can say which value the row should get, so it is made without
// one and does not meet the filter yet. It was gone from the screen as soon as the view read its rows again.

/** The id of the row that this makes. The server is asked for it: reading the answer that the browser got can hang. */
async function made(page: Page, desk: Desk, db: string, press: () => Promise<void>): Promise<string> {
  const ids = async () => (await desk.get<{ items: Array<{ id: string }> }>(`/databases/${db}/rows?limit=200`)).items.map((row) => row.id);
  const before = new Set(await ids());
  const answer = page.waitForResponse((r) => r.request().method() === 'POST' && /\/databases\/[^/]+\/rows$|\/duplicate$/.test(r.url()));
  await press();
  await answer;
  return (await ids()).find((id) => !before.has(id))!;
}

/** Closes the row that was made just now. Its window opens a moment after the answer of the server: Escape could come before that. */
const closeRow = (page: Page) => page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

/** Sort by name, which makes the view read its rows again. */
async function sortByName(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Sort', exact: true }).click();
  await page.getByRole('dialog', { name: 'Sort rows' }).getByRole('button', { name: /Add sort/ }).click();
  await page.keyboard.press('Escape');
}

/** Add a column, which makes the view read its rows again as well. */
async function addProperty(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Add property' }).first().click();
  const popover = page.locator('.db-add-prop-popover');
  await popover.getByRole('textbox').first().fill(name);
  await popover.getByRole('button', { name: 'Add property' }).click();
}

async function unsure(desk: Desk, names: string[]) {
  const { id: db } = await desk.database('Tasks');
  const team = await desk.property(db, 'Team', 'text');
  const note = await desk.property(db, 'Note', 'text');
  for (const name of names) await desk.row(db, name, { [team]: 'Blue' });
  return { db, team, note, filter: { or: [{ propertyId: team, op: 'contains', value: 'Bl' }, { propertyId: note, op: 'is_not_empty' }] } };
}

test('a new row that does not meet the filter yet stays in the table until the view is opened anew', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, note, team, filter } = await unsure(desk, ['Bravo', 'Alpha']);
  await desk.view(db, 'Unsure', 'table', { filter, footers: { [team]: 'count' } });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Unsure' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const footer = page.getByRole('row', { name: 'Column calculations' });
  const id = await made(page, desk, db, () => page.locator('.db-table-new-row-btn').click());
  const row = page.locator(`[data-row-id="${id}"]`);
  await expect(row).toHaveCount(1);

  await sortByName(page);
  await expect(tableTitles(page).first()).toHaveText('Alpha');
  await expect(row).toHaveCount(1);
  await expect(tableTitles(page)).toHaveCount(3);
  await expect(footer).toContainText('2');

  // A cell that is filled in, and what somebody else has changed since, are both there after the rows are read again.
  await desk.patch(`/rows/${id}`, { title: 'By somebody else' });
  await addProperty(page, 'One more');
  await expect(row).toContainText('By somebody else');
  await expect(tableTitles(page)).toHaveCount(3);

  // Once it meets the filter it is a row like the others: at its place, once, and in the footer.
  await desk.patch(`/rows/${id}`, { title: 'Alpha 2', values: { [note]: 'filled in' } });
  await addProperty(page, 'Another');
  await expect(tableTitles(page)).toHaveText(['Alpha', 'Alpha 2', 'Bravo']);
  await expect(footer).toContainText('3');

  const second = await made(page, desk, db, () => page.locator('.db-table-new-row-btn').click());
  const other = page.locator(`[data-row-id="${second}"]`);
  await expect(other).toHaveCount(1);
  await page.getByRole('tab').first().click();
  await expect(tableTitles(page)).toHaveCount(4);
  await page.getByRole('tab', { name: 'Unsure' }).click();
  await expect(tableTitles(page)).toHaveText(['Alpha', 'Alpha 2', 'Bravo']);
});

test('a search and a new filter are answered by the rows that match, and a row that was deleted does not come back', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, filter } = await unsure(desk, ['Bravo', 'Alpha']);
  await desk.view(db, 'Unsure', 'table', { filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Unsure' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const newRow = () => made(page, desk, db, () => page.locator('.db-table-new-row-btn').click());
  const [kept, deleted] = [await newRow(), await newRow()];
  await expect(tableTitles(page)).toHaveCount(4);

  const search = page.getByRole('searchbox', { name: 'Search within database' });
  await search.fill('Alp');
  await expect(tableTitles(page)).toHaveText(['Alpha']);
  await desk.delete(`/rows/${deleted}`);
  await search.fill('');
  await expect(tableTitles(page)).toHaveCount(3);
  await expect(page.locator(`[data-row-id="${kept}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-row-id="${deleted}"]`)).toHaveCount(0);

  await search.blur(); // the box gets narrower, and the button beside it moves
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await page.getByRole('dialog', { name: 'Filter rows' }).getByRole('textbox').first().fill('Blu');
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
});

test('a new card stays in its column of a board, and the column does not count it twice', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { id: db } = await desk.database('Tasks');
  const team = await desk.property(db, 'Team', 'text');
  const [soon, later] = [randomUUID(), randomUUID()];
  const options = [{ id: soon, name: 'Soon', color: 'gray' }, { id: later, name: 'Later', color: 'gray' }];
  const stage = await desk.property(db, 'Stage', 'select', { options });
  await desk.rows(db, { Team: team, Stage: stage }, Array.from({ length: 150 }, (_, i) => [`Task ${1000 + i}`, 'Blue', 'Soon']));
  const filter = { propertyId: team, op: 'contains', value: 'Bl' };
  await desk.view(db, 'Board', 'board', { groupBy: { propertyId: stage }, filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Board' }).click();
  const column = page.locator('.db-board-col').filter({ has: page.locator('.db-board-col-head').filter({ hasText: 'Soon' }) });
  const count = column.locator('.db-board-col-count');
  await expect(count).toHaveText('150');
  const cards = column.locator('.db-board-card');
  const make = async (title: string) => {
    const id = await made(page, desk, db, () => column.getByRole('button', { name: 'New' }).click());
    await desk.patch(`/rows/${id}`, { title });
    await closeRow(page);
    return id;
  };
  await make('Without a team');
  // This one meets the filter by now, and is on a page of the server that is not loaded yet.
  await desk.patch(`/rows/${await make('Zulu')}`, { values: { [team]: 'Blue' } });
  const gone = await make('Deleted soon');
  await expect(count).toHaveText('153');
  await sortByName(page);
  await expect(cards.filter({ hasText: 'Without a team' })).toHaveCount(1);
  await expect(cards.filter({ hasText: 'Zulu' })).toHaveCount(1);
  await expect(cards).toHaveCount(103);
  await expect(count).toHaveText('153');
  await desk.delete(`/rows/${gone}`);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(cards).toHaveCount(152);
  await expect(count).toHaveText('152');
  await expect(cards.last()).toContainText('Without a team');
});

test('a new row stays in a table whose empty groups are hidden', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { id: db } = await desk.database('Tasks');
  const team = await desk.property(db, 'Team', 'text');
  const soon = randomUUID();
  const stage = await desk.property(db, 'Stage', 'select', { options: [{ id: soon, name: 'Soon', color: 'gray' }] });
  for (const name of ['Bravo', 'Alpha']) await desk.row(db, name, { [team]: 'Blue', [stage]: soon });
  const filter = { propertyId: team, op: 'contains', value: 'Bl' };
  await desk.view(db, 'Groups', 'table', { groupBy: { propertyId: stage, hideEmpty: true }, filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Groups' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const id = await made(page, desk, db, () => page.locator('.db-split-main').click());
  await closeRow(page);
  await expect(page.locator(`[data-row-id="${id}"]`)).toHaveCount(1);
  await sortByName(page);
  await expect(tableTitles(page).first()).toHaveText('Alpha');
  await expect(page.locator(`[data-row-id="${id}"]`)).toHaveCount(1);
});

test('a new row stays in a calendar and in a timeline, on its days', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { id: db } = await desk.database('Tasks');
  const team = await desk.property(db, 'Team', 'text');
  const day = await desk.property(db, 'Day', 'date');
  await page.goto('/');
  const today = await page.evaluate(() => new Date().toLocaleDateString('sv')); // 2026-12-25, where the browser is
  await desk.row(db, 'Someday', { [team]: 'Blue' });
  await desk.row(db, 'Now', { [team]: 'Blue', [day]: { start: today } });
  const filter = { propertyId: team, op: 'contains', value: 'Bl' };
  await desk.view(db, 'Calendar', 'calendar', { calendar: { datePropertyId: day }, filter });
  await desk.view(db, 'Timeline', 'timeline', { timeline: { startPropertyId: day, zoom: 'week' }, filter });
  await desk.openInBrowser(page, 'Tasks');

  await page.getByRole('tab', { name: 'Calendar' }).click();
  const chips = page.locator('.db-cal-chip');
  await expect(chips).toHaveText(['Now']);
  const inCalendar = await made(page, desk, db, () => page.getByRole('button', { name: `Add item on ${today}` }).click());
  await desk.patch(`/rows/${inCalendar}`, { title: 'Made here' });
  await closeRow(page);
  await page.getByRole('button', { name: 'Next month' }).click();
  await page.getByRole('button', { name: 'Next month' }).click();
  await expect(chips).toHaveCount(0);
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(chips.filter({ hasText: 'Made here' })).toHaveCount(1);
  await expect(chips).toHaveCount(2);

  await page.getByRole('tab', { name: 'Timeline' }).click();
  const bars = page.locator('.db-timeline-bar-label');
  const undated = page.getByRole('complementary', { name: 'Rows without dates' });
  await expect(bars).toHaveText(['Now']);
  await expect(undated.locator('.db-board-col-count')).toHaveText('1');
  const inTimeline = await made(page, desk, db, () => page.locator('.db-split-main').click());
  await desk.patch(`/rows/${inTimeline}`, { title: 'Also made here' });
  await closeRow(page);
  await page.getByRole('button', { name: 'Next range' }).click();
  await expect(undated.locator('.db-nodate-title').filter({ hasText: 'Also made here' })).toHaveCount(1);
  await expect(undated.locator('.db-board-col-count')).toHaveText('2');

  // With a day it has a bar, and no empty line where the timeline does not show that day.
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.ok());
  await undated.getByRole('button', { name: 'Schedule Also made here for today' }).click();
  await saved;
  await expect(undated.locator('.db-board-col-count')).toHaveText('1');
  await expect(bars).toHaveCount(2);
  await page.getByRole('button', { name: 'Next range' }).click();
  await expect(bars).toHaveCount(0);
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(bars).toHaveCount(2);
  await expect(bars.filter({ hasText: 'Also made here' })).toHaveCount(1);
});

test('a copy of such a row stays as well', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, filter } = await unsure(desk, ['Bravo', 'Alpha']);
  await desk.view(db, 'Unsure', 'table', { filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Unsure' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const id = await made(page, desk, db, () => page.locator('.db-table-new-row-btn').click());
  await page.locator(`[data-row-id="${id}"]`).getByRole('gridcell').nth(1).click({ button: 'right' });
  const copy = await made(page, desk, db, () => page.getByRole('menuitem', { name: 'Duplicate' }).click());
  await sortByName(page);
  await expect(tableTitles(page).first()).toHaveText('Alpha');
  await expect(page.locator(`[data-row-id="${copy}"]`)).toHaveCount(1);
  await expect(tableTitles(page)).toHaveCount(4);
});

test('a view that was left keeps its new rows to itself', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, filter } = await unsure(desk, ['Bravo', 'Alpha']);
  await desk.view(db, 'First', 'table', { filter });
  await desk.view(db, 'Second', 'table', { filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'First' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const newRow = page.locator('.db-table-new-row-btn');
  const hold = async (what: string, method: string) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(what, async (route) => {
      if (route.request().method() === method) await held;
      await route.fallback();
    });
    return release;
  };

  // Made while the first view was open, but there only after the second one has been opened.
  const letMake = await hold(`**/api/databases/${db}/rows`, 'POST');
  const answer = made(page, desk, db, async () => {
    await newRow.click();
    await page.getByRole('tab', { name: 'Second' }).click();
    await expect(page.locator('.db-view-body.is-syncing')).toHaveCount(0);
    letMake();
  });
  await answer;
  await sortByName(page);
  await expect(tableTitles(page)).toHaveText(['Alpha', 'Bravo']);

  // Rows of the second view that are still being asked for when the first one is opened again.
  await made(page, desk, db, () => newRow.click());
  const letRead = await hold(`**/api/databases/${db}/rows?*ids=*`, 'GET');
  const asked = page.waitForRequest(/[?&]ids=/);
  await addProperty(page, 'One more');
  await asked;
  await page.getByRole('tab', { name: 'First' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const late = page.waitForResponse(/[?&]ids=/);
  letRead();
  await (await late).finished();
  await painted(page);
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
});

test('a new row that was deleted goes with the next answer; when it cannot be read, the view is there and says nothing', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, filter } = await unsure(desk, ['Bravo', 'Alpha']);
  await desk.view(db, 'Unsure', 'table', { filter });
  await desk.openInBrowser(page, 'Tasks');
  await page.getByRole('tab', { name: 'Unsure' }).click();
  await expect(tableTitles(page)).toHaveText(['Bravo', 'Alpha']);
  const newRow = () => made(page, desk, db, () => page.locator('.db-table-new-row-btn').click());
  const [kept, deleted] = [await newRow(), await newRow()];
  await expect(tableTitles(page)).toHaveCount(4);

  const byId = /\/api\/databases\/[^/]+\/rows\?.*ids=/;
  await page.route(byId, (route) => route.fulfill({ status: 500, json: { error: 'broken' } }));
  const refused = page.waitForResponse(byId);
  await sortByName(page);
  expect((await refused).status()).toBe(500);
  await expect(tableTitles(page).first()).toHaveText('Alpha');
  await expect(tableTitles(page)).toHaveCount(4);
  await expect(page.locator(`[data-row-id="${kept}"]`)).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.unroute(byId);

  await desk.delete(`/rows/${deleted}`);
  await addProperty(page, 'One more');
  await expect(page.locator(`[data-row-id="${deleted}"]`)).toHaveCount(0);
  await expect(page.locator(`[data-row-id="${kept}"]`)).toHaveCount(1);
  await expect(tableTitles(page)).toHaveCount(3);
});
