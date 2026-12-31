import { expect, test } from './fixtures.ts';
import { Desk, painted, typeFast } from './big-database.ts';

// Audit 2026-12-22: relation cells and their picker knew only the first 200 rows of the other database, so a link to row 701
// read "Untitled" and row 801 could not be picked. Titles now come with the rows, and the picker asks the server.

async function linkedDatabases(desk: Desk) {
  const target = await desk.database('Companies');
  await desk.rows(target.id, {}, Array.from({ length: 900 }, (_, i) => [`Company ${i + 1}`]));
  const far = (await desk.get<{ items: Array<{ id: string }> }>(`/databases/${target.id}/rows?title=company%20701`)).items[0].id;
  const db = await desk.database('Deals');
  const rel = await desk.property(db.id, 'Company', 'relation', { targetDatabaseId: target.id, limit: 'many' });
  const deal = await desk.row(db.id, 'First deal', { [rel]: [far] });
  await desk.view(db.id, 'All', 'table');
  return { rel, deal };
}

test('a link shows the real title and any row of the other database can be found and picked', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const { rel, deal } = await linkedDatabases(desk);
  await desk.openInBrowser(page, 'Deals');
  const cell = page.locator('[data-cell="0-1"]');
  await expect(cell.locator('.db-relation-chip')).toHaveText(['Company 701']);

  await cell.click();
  const picker = page.getByRole('dialog', { name: 'Link Company' });
  await expect(picker.getByRole('button', { name: 'Company 1', exact: true })).toBeVisible();
  const searches: string[] = [];
  page.on('request', (r) => {
    const title = new URL(r.url()).searchParams.get('title');
    if (title !== null) searches.push(title);
  });
  await typeFast(picker.getByPlaceholder('Search linked rows…'), 'company 801');
  await expect(picker.locator('.db-popover-option')).toHaveText(['Company 801']);
  expect(searches).toEqual(['company 801']);
  await picker.getByRole('button', { name: 'Company 801' }).click();
  await expect(picker.locator('.db-popover-option.selected')).toHaveText(['Company 801']);
  await picker.getByPlaceholder('Search linked rows…').fill('nothing like it');
  await expect(picker.getByText('No rows found')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(cell.locator('.db-relation-chip')).toHaveText(['Company 701', 'Company 801']);

  // Saved, and read back with both titles after a reload, in the table and in the open row.
  const stored = async () => (await desk.get<{ values: Record<string, unknown[]> }>(`/rows/${deal}`)).values[rel].length;
  await expect.poll(stored).toBe(2);
  await page.reload();
  await expect(cell.locator('.db-relation-chip')).toHaveText(['Company 701', 'Company 801']);
  await page.getByRole('button', { name: 'Row actions for First deal' }).click();
  await page.getByRole('menuitem', { name: /^Open(?! in)/ }).click();
  await expect(page.getByRole('region', { name: 'Row properties' }).locator('.db-relation-chip')).toHaveText(['Company 701', 'Company 801']);
});

test('in the picker a late answer never replaces a newer one', async ({ page, request }) => {
  const desk = await Desk.open(request);
  await linkedDatabases(desk);
  await desk.openInBrowser(page, 'Deals');
  await page.locator('[data-cell="0-1"]').click();
  const picker = page.getByRole('dialog', { name: 'Link Company' });
  const box = picker.getByPlaceholder('Search linked rows…');
  await expect(picker.getByRole('button', { name: 'Company 1', exact: true })).toBeVisible();

  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route(/title=company\+80(&|$)/, async (route) => {
    await held;
    await route.continue();
  });
  const slow = page.waitForRequest(/title=company\+80(&|$)/);
  await box.fill('company 80');
  const late = (await slow).response();
  await box.fill('company 899');
  await expect(picker.locator('.db-popover-option')).toHaveText(['Company 899']);
  release();
  await (await late)?.finished();
  await painted(page);
  await expect(picker.locator('.db-popover-option')).toHaveText(['Company 899']);
});
