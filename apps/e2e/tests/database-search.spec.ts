import { expect, test } from './fixtures.ts';
import { Desk, painted, tableTitles, typeFast } from './big-database.ts';

// Audit 2026-12-22: the search box of a database looked only at the rows the browser had loaded (the first 100), so row 850
// of 900 was "not there", without a hint. It now asks the server, once per pause in the typing.

const BOX = 'Search within database';

async function bigDatabase(desk: Desk) {
  const db = await desk.database('Big list');
  const options = ['Hot', 'Warm', 'Cold'].map((name) => ({ id: crypto.randomUUID(), name, color: 'gray' }));
  const stage = await desk.property(db.id, 'Stage', 'select', { options });
  await desk.rows(db.id, { Stage: stage }, Array.from({ length: 900 }, (_, i) => [`Item ${i + 1}`, options[i % 3].name]));
  return { db, stage, options };
}

test('search finds a row that is not loaded, together with the filter of the view, and Load more goes on with it', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db, stage, options } = await bigDatabase(desk);
  await desk.view(db.id, 'All', 'table');
  await desk.view(db.id, 'Hot only', 'table', { filter: { propertyId: stage, op: 'eq', value: options[0].id } });
  await desk.openInBrowser(page, 'Big list');
  await expect(tableTitles(page)).toHaveCount(100);

  const box = page.getByLabel(BOX);
  await box.fill('item 850');
  await expect(tableTitles(page)).toHaveText(['Item 850']);
  await box.fill('no such row');
  await expect(tableTitles(page)).toHaveCount(0);
  await expect(page.getByText('No rows match the current view.')).toBeVisible();

  // More hits than one page: Load more brings the rest of the hits, not the rest of the database.
  await box.fill('item 8');
  await expect(tableTitles(page)).toHaveCount(100);
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(tableTitles(page)).toHaveCount(111); // 8, 80-89, 800-899
  await expect(tableTitles(page).filter({ hasNotText: /^Item 8/ })).toHaveCount(0);

  // Another view of the same database: the search stays, and works inside its filter.
  await page.getByRole('tab', { name: 'Hot only' }).click();
  await box.fill('item 85');
  await expect(tableTitles(page)).toHaveText(['Item 85', 'Item 850', 'Item 853', 'Item 856', 'Item 859']);

  await box.fill('');
  await expect(tableTitles(page)).toHaveCount(100);
  await expect(tableTitles(page).first()).toHaveText('Item 1');
});

test('typing sends one request, and a late answer never replaces a newer one', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db } = await bigDatabase(desk);
  await desk.view(db.id, 'All', 'table');
  await desk.openInBrowser(page, 'Big list');
  await expect(tableTitles(page)).toHaveCount(100);
  const box = page.getByLabel(BOX);

  const searches: string[] = [];
  page.on('request', (r) => {
    const q = new URL(r.url()).searchParams.get('q');
    if (q !== null) searches.push(q);
  });
  await typeFast(box, 'Item 850');
  await expect(tableTitles(page)).toHaveText(['Item 850']);
  expect(searches).toEqual(['Item 850']);

  // Hold back the answer to "Item 7" until the answer to "Item 701" is on the screen.
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(/\/rows\?.*q=Item\+7(&|$)/, async (route) => {
    await held;
    await route.continue();
  });
  const slow = page.waitForRequest(/q=Item\+7(&|$)/);
  await box.fill('Item 7');
  const late = (await slow).response();
  await box.fill('Item 701');
  await expect(tableTitles(page)).toHaveText(['Item 701']);
  release();
  expect((await late)?.status()).toBe(200);
  await (await late)?.finished();
  await painted(page);
  await expect(tableTitles(page)).toHaveText(['Item 701']);
});

test('an open row stays open when it no longer matches the search and the rows are read again', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { db } = await bigDatabase(desk);
  await desk.view(db.id, 'All', 'table');
  await desk.openInBrowser(page, 'Big list');
  await page.getByLabel(BOX).fill('item 850');
  await expect(tableTitles(page)).toHaveText(['Item 850']);
  await page.getByRole('button', { name: 'Row actions for Item 850' }).click();
  await page.getByRole('menuitem', { name: /^Open(?! in)/ }).click();
  const title = page.getByLabel('Page title');
  await expect(title).toHaveValue('Item 850');
  await title.fill('Renamed');
  await title.press('Enter');
  await expect(tableTitles(page)).toHaveText(['Renamed']);

  // Adding a property reads the rows again: the search still says "item 850", so the row leaves the table.
  await page.getByRole('button', { name: 'Add a property' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Extra');
  await page.locator('.db-add-prop-popover').getByRole('button', { name: 'Add property' }).click();
  await expect(page.getByRole('region', { name: 'Row properties' }).getByText('Extra')).toBeVisible();
  await expect(tableTitles(page)).toHaveCount(0);
  await expect(title).toHaveValue('Renamed');

  // It is still the row: a cell changed here is saved and shown.
  const extra = page.locator('.db-peek-prop-row', { hasText: 'Extra' }).locator('.db-peek-prop-val');
  await extra.locator('> *').first().click();
  await extra.getByRole('textbox').fill('still here');
  await extra.getByRole('textbox').press('Enter');
  await expect(extra).toHaveText('still here');
  await expect.poll(async () => (await desk.get<{ items: unknown[] }>(`/databases/${db.id}/rows?q=still%20here`)).items.length).toBe(1);
});
