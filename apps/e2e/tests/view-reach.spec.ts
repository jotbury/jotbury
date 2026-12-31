import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { Desk } from './big-database.ts';

// Audit 2026-12-22: a board said "hot 25" where there are 225, and a calendar and a timeline were made from the first 100
// rows without saying so. Counts are those of all rows of the view; a calendar and a timeline have every row of the days
// they show; "Load more" reaches the rest.

const HOT = '11111111-1111-4111-8111-111111111111';
const COLD = '22222222-2222-4222-8222-222222222222';
const STAGES = { options: [{ id: HOT, name: 'Hot', color: 'red' }, { id: COLD, name: 'Cold', color: 'blue' }] };

/** The date `days` from today, as the app works it out. */
function dayFromToday(page: Page, days: number): Promise<string> {
  return page.evaluate((delta) => {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() + delta)).toISOString().slice(0, 10);
  }, days);
}

/** Day `day` of the month `months` from this one. */
function dayOfMonth(page: Page, months: number, day: number): Promise<string> {
  return page.evaluate(([m, d]) => {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth() + m, d)).toISOString().slice(0, 10);
  }, [months, day] as const);
}

test('the columns of a board and the groups of a table count every row, loaded or not', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const db = await desk.database('Leads');
  const stage = await desk.property(db.id, 'Stage', 'select', STAGES);
  // 900 rows: every fourth is hot (225), the rest cold.
  await desk.rows(db.id, { Stage: stage }, Array.from({ length: 900 }, (_, i) => [`Lead ${i + 1}`, i % 4 === 0 ? 'Hot' : 'Cold']));
  await desk.view(db.id, 'Board', 'board', { groupBy: { propertyId: stage }, board: { cardProperties: [] } });
  await desk.view(db.id, 'Grouped', 'table', { groupBy: { propertyId: stage } });
  await desk.openInBrowser(page, 'Leads');

  await page.getByRole('tab', { name: 'Board' }).click();
  const column = (name: string) => page.locator('.db-board-col').filter({ has: page.locator('.db-board-col-head', { hasText: name }) });
  const count = (name: string) => column(name).locator('.db-board-col-count');
  await expect(count('Hot')).toHaveText('225');
  await expect(count('Cold')).toHaveText('675');
  await expect(column('Hot').locator('.db-board-card')).toHaveCount(25);

  // Moving a card moves the count with it; loading more does not change it.
  // The drag is let go once the app shows that it takes the card there (the second move over the same spot tells it).
  await column('Hot').locator('.db-board-card').first().hover();
  await page.mouse.down();
  await column('Cold').locator('.db-board-col-head').hover({ position: { x: 130, y: 8 } });
  await expect(page.locator('.db-board-card.is-dragging')).toHaveCount(1);
  await column('Cold').locator('.db-board-col-head').hover({ position: { x: 140, y: 8 } });
  await expect(column('Cold')).toHaveClass(/is-drag-over/);
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.ok());
  await page.mouse.up();
  await expect(count('Hot')).toHaveText('224');
  await expect(count('Cold')).toHaveText('676');
  await saved;
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(column('Hot').locator('.db-board-card')).toHaveCount(49);
  await expect(count('Hot')).toHaveText('224');
  await expect(count('Cold')).toHaveText('676');
  await column('Hot').getByRole('button', { name: 'New' }).click();
  await expect(count('Hot')).toHaveText('225');
  await page.getByRole('dialog', { name: 'Untitled row' }).getByRole('button', { name: 'Close', exact: true }).click();

  await page.getByRole('tab', { name: 'Grouped' }).click();
  await expect(page.getByRole('rowgroup', { name: 'Hot' }).locator('.db-board-col-count')).toHaveText('225');
  await expect(page.getByRole('rowgroup', { name: 'Cold' }).locator('.db-board-col-count')).toHaveText('676');
});

test('a calendar has every row of the month it shows, also after moving to another month', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const db = await desk.database('Plans');
  const day = await desk.property(db.id, 'Day', 'date');
  await page.goto('/');
  const [thisMonth, lastMonth, longAgo] = [await dayOfMonth(page, 0, 15), await dayOfMonth(page, -1, 15), await dayOfMonth(page, -9, 15)];
  await desk.rows(db.id, { Day: day }, [
    ...Array.from({ length: 300 }, (_, i) => [`Old ${i + 1}`, longAgo]),
    ...Array.from({ length: 450 }, (_, i) => [`Now ${i + 1}`, thisMonth]),
    ...Array.from({ length: 150 }, (_, i) => [`Before ${i + 1}`, lastMonth]),
  ]);
  await desk.view(db.id, 'Calendar', 'calendar', { calendar: { datePropertyId: day } });
  await desk.openInBrowser(page, 'Plans');
  const cell = (iso: string) => page.getByRole('gridcell').filter({ has: page.getByRole('button', { name: `Add item on ${iso}` }) });
  await page.getByRole('tab', { name: 'Calendar' }).click();
  await expect(cell(thisMonth).getByText('+447 more')).toBeVisible();
  await cell(thisMonth).getByText('+447 more').click();
  await expect(page.getByRole('dialog', { name: `Items on ${thisMonth}` }).getByRole('button', { name: 'Now 450', exact: true })).toBeAttached();
  await page.getByRole('dialog', { name: `Items on ${thisMonth}` }).getByRole('button', { name: 'Close' }).click();

  await page.getByRole('button', { name: 'Previous month' }).click();
  await expect(cell(lastMonth).getByText('+147 more')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);

  // The search goes on inside the month.
  await page.getByLabel('Search within database').fill('Before 14');
  await expect(cell(lastMonth).locator('.db-cal-chip')).toHaveText(['Before 14', 'Before 140', 'Before 141']);
  await expect(cell(lastMonth).getByText('+8 more')).toBeVisible();
});

test('a timeline has every bar of its days and the real number of rows without a date', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const db = await desk.database('Projects');
  const start = await desk.property(db.id, 'Start', 'date');
  await page.goto('/');
  const [longAgo, soon, later] = [await dayFromToday(page, -400), await dayFromToday(page, 5), await dayFromToday(page, 140)];
  await desk.rows(db.id, { Start: start }, [
    ...Array.from({ length: 400 }, (_, i) => [`Old ${i + 1}`, longAgo]),
    ...Array.from({ length: 250 }, (_, i) => [`Soon ${i + 1}`, soon]),
    ...Array.from({ length: 249 }, (_, i) => [`Someday ${i + 1}`, '']),
    ['Later', later],
  ]);
  await desk.row(db.id, 'Long one', { [start]: { start: longAgo, end: later } });
  await desk.view(db.id, 'Timeline', 'timeline', { timeline: { startPropertyId: start, zoom: 'month' } });
  await desk.openInBrowser(page, 'Projects');
  await page.getByRole('tab', { name: 'Timeline' }).click();
  const bars = page.locator('.db-timeline-bar-label');
  const undated = page.getByRole('complementary', { name: 'Rows without dates' });
  await expect(bars).toHaveCount(251); // the last day on the screen is 135 days from today
  await expect(bars.filter({ hasText: 'Long one' })).toHaveCount(1);
  await expect(undated.locator('.db-board-col-count')).toHaveText('249');
  await expect(undated.locator('.db-nodate-title')).toHaveCount(100);

  // A row that gets a date leaves the list and the number; "Load more" goes on with the rows without a date.
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.ok());
  await undated.getByRole('button', { name: 'Schedule Someday 1 for today' }).click();
  await expect(bars).toHaveCount(252);
  await expect(undated.locator('.db-board-col-count')).toHaveText('248');
  await saved;
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(undated.locator('.db-nodate-title')).toHaveCount(199);
  await expect(undated.locator('.db-board-col-count')).toHaveText('248');

  await page.getByRole('button', { name: 'Next range' }).click();
  await expect(bars.filter({ hasText: 'Later' })).toHaveCount(1);
  await expect(bars).toHaveCount(253);
  await page.getByRole('button', { name: 'Week' }).click();
  await expect(bars.filter({ hasText: 'Later' })).toHaveCount(0);
  await expect(bars).toHaveCount(252);
});
