import type { Page, Response, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { Desk, painted, tableTitles } from './big-database.ts';
import { loginViaUi } from '../helpers.ts';

// A saved view can have a filter or a sort that the server refuses: one by a formula over linked rows, in a database of more
// than 50,000 rows. Such a view must still open, say why, never show the rows of the view before it as if they were its own,
// and let the person take the filter or sort away. A test cannot make 50,000 rows, so this one gives the server's answer
// (apps/api/test/relation-live-filters.test.ts has the real one) for as long as the saved view uses the formula.

const REASON = 'cannot filter or sort by "Links": it is a formula that reads a relation or a rollup, and this database has more than 50000 rows';

async function setUp(page: Page, desk: Desk) {
  const db = await desk.database('Leads');
  const target = await desk.database('People');
  const rel = await desk.property(db.id, 'People', 'relation', { targetDatabaseId: target.id });
  const links = await desk.property(db.id, 'Links', 'formula', { expression: 'length(prop("People"))' });
  const day = await desk.property(db.id, 'Day', 'date');
  const done = await desk.property(db.id, 'Done', 'checkbox');
  const today = await page.evaluate(() => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10));
  const person = await desk.row(target.id, 'Ann');
  await desk.row(db.id, 'With a link', { [rel]: [person], [day]: { start: today } });
  await desk.row(db.id, 'Without one', { [day]: { start: today } });
  await page.route(/\/api\/views\/[^/]+\/rows/, async (route) => {
    const id = /views\/([^/]+)\/rows/.exec(route.request().url())![1];
    const views = await desk.get<Array<{ id: string; config: object }>>(`/databases/${db.id}/views`);
    const { unsaved } = (route.request().postDataJSON() ?? {}) as { unsaved?: object };
    const uses = JSON.stringify({ ...(views.find((v) => v.id === id)?.config ?? {}), ...unsaved }).includes(links);
    if (uses) await route.fulfill({ status: 400, json: { error: REASON } });
    else await route.continue();
  });
  const byLinks = { filter: { and: [{ propertyId: links, op: 'gt', value: 0 }] } };
  return { db, day, done, links, byLinks };
}

/** Wait until the page has worked on an answer: it has arrived in full, and a request made after it has been answered too. */
async function workedOn(page: Page, answer: Promise<Response>) {
  await (await answer).finished();
  await page.evaluate(async () => {
    await (await fetch('/api/workspaces')).text();
  });
  await painted(page);
}

/** What a view shows when it is refused, and that taking the filter away brings the rows. */
async function removeTheFilter(page: Page) {
  const reason = page.getByRole('alert').filter({ hasText: REASON });
  await expect(reason).toBeVisible();
  await expect(page.getByText('Without one', { exact: true })).toHaveCount(0);
  await expect(page.getByText('With a link', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Filter', exact: true }).first().click();
  await page.getByRole('dialog', { name: 'Filter rows' }).getByRole('button', { name: 'Remove filter' }).click();
  await expect(page.getByText('Without one', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('With a link', { exact: true }).first()).toBeVisible();
  await expect(reason).toHaveCount(0);
  await page.keyboard.press('Escape');
}

test('a view with a refused filter says why in every layout, and works again without the filter', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, day, done, byLinks } = await setUp(page, desk);
  const layouts: Array<[string, Record<string, unknown>]> = [
    ['table', {}],
    ['board', { groupBy: { propertyId: done } }],
    ['list', {}],
    ['gallery', {}],
    ['calendar', { calendar: { datePropertyId: day } }],
    ['timeline', { timeline: { startPropertyId: day } }],
  ];
  for (const [type, config] of layouts) await desk.view(db.id, `By links ${type}`, type, { ...config, ...byLinks });
  await desk.openInBrowser(page, 'Leads');
  for (const [type] of layouts) {
    await test.step(type, async () => {
      await page.getByRole('tab').first().click();
      await expect(page.getByText('Without one', { exact: true }).first()).toBeVisible();
      await page.getByRole('tab', { name: `By links ${type}` }).click();
      await removeTheFilter(page);
    });
  }
});

test('a refused timeline does not keep the number of rows without a date of the one before it', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, day, byLinks } = await setUp(page, desk);
  await desk.rows(db.id, {}, Array.from({ length: 120 }, (_, i) => [`Someday ${i + 1}`])); // more than are loaded at once
  await desk.view(db.id, 'All days', 'timeline', { timeline: { startPropertyId: day } });
  await desk.view(db.id, 'By links', 'timeline', { timeline: { startPropertyId: day }, ...byLinks });
  await desk.openInBrowser(page, 'Leads');
  await page.getByRole('tab', { name: 'All days' }).click();
  const count = page.getByRole('complementary', { name: 'Rows without dates' }).locator('.db-board-col-count');
  await expect(count).toHaveText('120');
  await page.getByRole('tab', { name: 'By links' }).click();
  await expect(page.getByRole('alert')).toContainText(REASON);
  await expect(count).toHaveText('0');
});

test('the same for a refused sort, and for a view inside a page', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, links, byLinks } = await setUp(page, desk);
  await desk.view(db.id, 'Sorted', 'table', { sorts: [{ propertyId: links, direction: 'desc' }] });
  const inside = await desk.view(db.id, 'Inside', 'table', byLinks);
  const host = await desk.post(`/workspaces/${desk.workspaceId}/pages`, { title: 'Host page' });
  const doc = { type: 'doc', content: [{ type: 'databaseView', attrs: { databaseId: db.id, viewId: inside } }] };
  await desk.post('/blocks', { pageId: host.id, type: 'doc', content: JSON.stringify(doc) });

  await desk.openInBrowser(page, 'Leads');
  await expect(page.getByText('Without one', { exact: true }).first()).toBeVisible();
  await page.getByRole('tab', { name: 'Sorted' }).click();
  const reason = page.getByRole('alert').filter({ hasText: REASON });
  await expect(reason).toBeVisible();
  await expect(page.getByText('Without one', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sort (1)', exact: true }).click();
  await page.getByRole('dialog', { name: 'Sort rows' }).getByRole('button', { name: 'Remove sort' }).click();
  await expect(page.getByText('Without one', { exact: true }).first()).toBeVisible();
  await expect(reason).toHaveCount(0);

  // A refused sort added to the view that is open: its rows are not in that order, so they go.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Sort', exact: true }).click();
  const sorts = page.getByRole('dialog', { name: 'Sort rows' });
  await sorts.getByRole('button', { name: /Add sort/ }).click();
  await sorts.getByLabel('Sort property').selectOption({ label: 'Links' });
  await expect(reason).toBeVisible();
  await expect(tableTitles(page)).toHaveCount(0);
  await sorts.getByRole('button', { name: 'Remove sort' }).click();
  await expect(tableTitles(page)).toHaveCount(2);
  await expect(reason).toHaveCount(0);

  await page.locator('.sidebar .page-name', { hasText: 'Host page' }).first().click();
  await expect(page.getByRole('tab', { name: 'Inside' })).toBeVisible();
  await removeTheFilter(page);
});

for (const late of ['refusal', 'rows'] as const) {
  test(`the late ${late} of a view that was left does not replace the rows of the one that is open`, async ({ page, request }) => {
    const desk = await Desk.open(request);
    const { db, day, byLinks } = await setUp(page, desk);
    const nothing = { filter: { and: [{ propertyId: day, op: 'is_empty' }] } };
    const slow = await desk.view(db.id, 'Slow', 'table', late === 'refusal' ? byLinks : nothing);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(`**/api/views/${slow}/rows*`, async (route) => {
      await held;
      await route.fallback();
    });
    await desk.openInBrowser(page, 'Leads');
    await expect(tableTitles(page)).toHaveText(['With a link', 'Without one']);
    const asked = page.waitForRequest(`**/api/views/${slow}/rows*`);
    await page.getByRole('tab', { name: 'Slow' }).click();
    await asked;
    await page.getByRole('tab').first().click();
    await expect(page.locator('.db-view-body.is-syncing')).toHaveCount(0);
    const answered = page.waitForResponse(`**/api/views/${slow}/rows*`);
    release();
    await workedOn(page, answered);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(tableTitles(page)).toHaveText(['With a link', 'Without one']);
  });
}

test('what was saved late in a view that was left does not bring its rows back', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, day, done } = await setUp(page, desk);
  const empty = await desk.view(db.id, 'Empty', 'table', {
    filter: { and: [{ propertyId: day, op: 'is_empty' }] },
    sorts: [{ propertyId: done, direction: 'asc' }],
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**/api/views/${empty}`, async (route) => {
    await held;
    await route.continue();
  });
  await desk.openInBrowser(page, 'Leads');
  await page.getByRole('tab', { name: 'Empty' }).click();
  await expect(page.getByText('No rows match the current view.')).toBeVisible();
  const saving = page.waitForRequest((r) => r.method() === 'PATCH' && r.url().endsWith(`/api/views/${empty}`));
  await page.getByRole('button', { name: 'Group', exact: true }).click();
  await page.getByRole('dialog', { name: 'Group rows' }).getByRole('combobox').first().selectOption({ label: 'Done' });
  await saving;
  await page.keyboard.press('Escape');
  await page.getByRole('tab').first().click();
  await expect(tableTitles(page)).toHaveText(['With a link', 'Without one']);

  let asked = 0;
  page.on('request', (r) => (asked += r.url().includes(`/api/views/${empty}/rows`) ? 1 : 0));
  const saved = page.waitForResponse(`**/api/views/${empty}`);
  release();
  await workedOn(page, saved);
  expect(asked).toBe(0);
  await expect(tableTitles(page)).toHaveText(['With a link', 'Without one']);
});

test('a failed "Load more" leaves the rows on screen; only the message about the rows goes away with them', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db } = await setUp(page, desk);
  await desk.rows(db.id, {}, Array.from({ length: 118 }, (_, i) => [`Lead ${i + 1}`]));
  await desk.view(db.id, 'Second', 'table');
  await desk.openInBrowser(page, 'Leads');
  await expect(tableTitles(page)).toHaveCount(100);
  const alert = page.getByRole('alert');

  let answer: 'busy' | 'refused' | 'gone' | null = 'busy';
  const busy = 'too many large requests at once, try again in a moment';
  await page.route(/\/api\/views\/[^/]+\/rows/, async (route) => {
    if (answer === 'busy') await route.fulfill({ status: 503, json: { error: busy } });
    else if (answer === 'refused') await route.fulfill({ status: 400, json: { error: 'invalid cursor' } });
    else if (answer === 'gone') await route.abort();
    else await route.fallback();
  });
  await page.getByRole('button', { name: /Load more/ }).click();
  await expect(alert).toContainText(busy);
  await expect(tableTitles(page)).toHaveCount(100);
  answer = 'refused'; // the next page is, for example after somebody else changed the sort: not the rows that are there
  await page.getByRole('button', { name: /Load more/ }).click();
  await expect(alert).toContainText('invalid cursor');
  await expect(tableTitles(page)).toHaveCount(100);
  answer = null;
  await page.getByRole('button', { name: /Load more/ }).click();
  await expect(tableTitles(page)).toHaveCount(120);
  await expect(alert).toHaveCount(0);

  // The same view, asked again after a change of its settings, without a connection.
  answer = 'gone';
  await page.getByRole('button', { name: 'Sort', exact: true }).click();
  const sorts = page.getByRole('dialog', { name: 'Sort rows' });
  await sorts.getByRole('button', { name: /Add sort/ }).click();
  await expect(alert).toHaveCount(1);
  await expect(tableTitles(page)).toHaveCount(0); // the 120 are not in the order that was asked for

  // Another message stays when rows arrive: here the one about settings that could not be saved.
  answer = null;
  await page.route('**/api/views/*', (route) => route.fulfill({ status: 400, json: { error: 'not saved' } }));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Save for everyone' }).click();
  await expect(alert).toContainText('not saved');
  const rows = page.waitForResponse(/\/api\/views\/[^/]+\/rows/);
  await page.getByRole('tab', { name: 'Second' }).click();
  await workedOn(page, rows);
  await expect(alert).toContainText('not saved');

  // Another view, opened without a connection, does not show the rows of the one before it.
  answer = 'gone';
  await expect(tableTitles(page)).toHaveCount(100);
  await page.getByRole('tab').first().click();
  await expect(alert).not.toContainText('not saved');
  await expect(tableTitles(page)).toHaveCount(0);
});

/** Drag a row onto the first one, and wait until the rows are read again: that is what a failed move leads to. */
async function dragToTheTop(page: Page, title: string) {
  const again = page.waitForRequest(/\/api\/views\/[^/]+\/rows/);
  const dragged = page.locator('.db-table-data-row').filter({ hasText: title });
  await dragged.hover();
  await dragged.locator('.db-row-drag-handle').dragTo(page.locator('.db-table-data-row').first().locator('[data-cell$="-0"]'));
  await again;
}

test('rows that the server refuses from now on leave the screen, although nothing else was asked for', async ({ page, request }) => {
  const desk = await Desk.open(request);
  await setUp(page, desk);
  await desk.openInBrowser(page, 'Leads');
  const titles = tableTitles(page);
  let status: number | null = null;
  await page.route(/\/api\/(views\/[^/]+\/rows|databases\/[^/]+\/rows\/reorder)/, (route) =>
    status ? route.fulfill({ status, json: { error: `refused with ${status}` } }) : route.fallback(),
  );
  for (const refusal of [400, 403, 404]) {
    await test.step(`${refusal}`, async () => {
      await expect(titles).toHaveText(['With a link', 'Without one']);
      status = refusal;
      await dragToTheTop(page, 'Without one');
      await expect(page.getByRole('alert')).toContainText(`refused with ${refusal}`);
      await expect(titles).toHaveCount(0);
      status = null;
      await page.reload();
    });
  }
});

// What a server that restarts or is busy says, and a connection that is gone: nothing of it is about the view.
const MOMENTARY: Array<[string, (route: Route) => Promise<void>]> = [
  ['503', (route) => route.fulfill({ status: 503, json: { error: 'not now' } })],
  ['502 of the tunnel', (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })],
  ['429', (route) => route.fulfill({ status: 429, json: { error: 'not now' } })],
  ['lost connection', (route) => route.abort()],
];
for (const [name, answer] of MOMENTARY) {
  test(`${name}: the rows that were asked for stay on screen, others are not shown in their place`, async ({ page, request }) => {
    const desk = await Desk.open(request);
    const { db, day } = await setUp(page, desk);
    await desk.row(db.id, 'Someday');
    await desk.view(db.id, 'Days', 'timeline', { timeline: { startPropertyId: day } });
    await desk.openInBrowser(page, 'Leads');
    const titles = tableTitles(page);
    await expect(titles).toHaveText(['With a link', 'Without one', 'Someday']);
    const alert = page.getByRole('alert');
    let down = true;
    await page.route(/\/api\/(views\/[^/]+\/rows|databases\/[^/]+\/rows\/reorder)/, (route) => (down ? answer(route) : route.fallback()));

    // Dragging a row while the server restarts: the move fails, and so does reading the rows again after it.
    await dragToTheTop(page, 'Someday');
    await expect(alert).toHaveCount(1);
    await painted(page);
    await expect(titles).toHaveCount(3);

    // A search, a sort and other days ask for something else: the rows from before would pass for their answer.
    const search = page.getByLabel('Search within database');
    await search.fill('Someday');
    await expect(titles).toHaveCount(0);
    await expect(alert).toHaveCount(1);
    down = false;
    await search.fill('');
    await expect(titles).toHaveCount(3);
    await expect(alert).toHaveCount(0);
    await search.blur(); // the empty box gets smaller, which moves the buttons before it

    down = true;
    await page.getByRole('button', { name: 'Sort', exact: true }).click();
    await page.getByRole('dialog', { name: 'Sort rows' }).getByRole('button', { name: /Add sort/ }).click();
    await expect(titles).toHaveCount(0);
    await expect(alert).toHaveCount(1);
    await page.keyboard.press('Escape');

    down = false;
    await page.getByRole('tab', { name: 'Days' }).click();
    const someday = page.getByRole('complementary', { name: 'Rows without dates' }).locator('.db-nodate-title');
    await expect(someday).toHaveText(['Someday']);
    down = true;
    await page.getByRole('button', { name: 'Next range' }).click();
    await expect(someday).toHaveCount(0);
    await expect(alert).toHaveCount(1);
  });
}

test('a database without a view shows its rows, or why it cannot', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db } = await setUp(page, desk);
  await page.route(`**/api/databases/${db.id}/views`, (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: [] }) : route.fulfill({ status: 403, json: { error: 'forbidden' } }),
  );
  await loginViaUi(page, desk.user);
  await page.locator('.sidebar .page-name', { hasText: 'Leads' }).first().click();
  await expect(tableTitles(page)).toHaveText(['With a link', 'Without one']);

  // A search that is answered after the next one does not replace its rows.
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  await page.route(`**/api/databases/${db.id}/rows?*q=link*`, async (route) => {
    await held;
    await route.continue();
  });
  const search = page.getByLabel('Search within database');
  const late = page.waitForRequest(/\/rows\?.*q=link/);
  const lateAnswer = page.waitForResponse(/\/rows\?.*q=link/);
  await search.fill('link');
  await late;
  await search.fill('without');
  await expect(tableTitles(page)).toHaveText(['Without one']);
  letGo();
  await workedOn(page, lateAnswer);
  await expect(tableTitles(page)).toHaveText(['Without one']);
  await search.fill('');
  await expect(tableTitles(page)).toHaveText(['With a link', 'Without one']);

  await page.route(`**/api/databases/${db.id}/rows*`, (route) => route.fulfill({ status: 503, json: { error: 'took too long' } }));
  await page.locator('.sidebar .page-name', { hasText: 'People' }).first().click();
  await expect(tableTitles(page)).toHaveText(['Ann']);
  await page.locator('.sidebar .page-name', { hasText: 'Leads' }).first().click();
  await expect(page.getByRole('alert')).toContainText('took too long');
  await expect(tableTitles(page)).toHaveCount(0);
});
