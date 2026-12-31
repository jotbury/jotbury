import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser } from '../helpers.ts';
import { Desk } from './big-database.ts';

// Conditional color, as in Notion: settings of a view color a row, or one cell of it, while a condition is met. The highest
// one that fits wins, and everybody who opens the view sees them.

const day = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const GRAY = 'rgb(241, 241, 239)';
const RED = 'rgb(253, 235, 236)';
const YELLOW = 'rgb(251, 243, 219)';

const panel = (page: Page) => page.getByRole('dialog', { name: 'Conditional color' });
const openPanel = (page: Page) => page.getByRole('button', { name: 'Conditional color', exact: true }).click();
const setting = (page: Page, n: number) => panel(page).getByRole('group', { name: `Color setting ${n}`, exact: true });
const row = (page: Page, title: string) => page.locator('.db-table-data-row').filter({ has: page.getByText(title, { exact: true }) });
const background = (of: Locator) => of.evaluate((el) => getComputedStyle(el).backgroundColor);
const isColored = (of: Locator, color: string) => expect.poll(() => background(of)).toBe(color);
async function pick(page: Page, n: number, name: string) {
  await setting(page, n).getByRole('button', { name: /^Background color/ }).click();
  await setting(page, n).getByRole('button', { name, exact: true }).click();
  await expect(setting(page, n).getByRole('button', { name: `Background color: ${name}` })).toBeVisible();
}

/** Mentees whose last day is past (gone), today (now), to come (next) or not known (open), in a table, a board, a calendar and a timeline. */
async function mentees(page: Page, desk: Desk) {
  const { id: db } = await desk.database('Mentees');
  const [off, size] = [await desk.property(db, 'Off board', 'date'), await desk.property(db, 'Size', 'number')];
  for (const [title, start, n] of [['gone', day(-1), 1], ['now', day(0), 2], ['next', day(1), 3], ['open', null, 4]] as const) {
    await desk.row(db, title, { [size]: n, ...(start ? { [off]: { start } } : {}) });
  }
  const view = await desk.view(db, 'Journey', 'table');
  const saved = async () => (await desk.get<Array<{ id: string; config: { colorRules?: unknown[] } }>>(`/databases/${db}/views`)).find((v) => v.id === view)!.config.colorRules;
  return { db, off, size, view, saved };
}

test('the rows whose day is past are gray: made in the panel, kept after a reload, and followed when a day changes', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const x = await mentees(page, desk);
  await desk.openInBrowser(page, 'Mentees');
  await page.getByRole('tab', { name: 'Journey' }).click();
  await expect(row(page, 'gone')).toBeVisible();
  const plain = await background(row(page, 'gone'));

  await openPanel(page);
  await panel(page).getByRole('button', { name: 'New color setting' }).click();
  const first = setting(page, 1);
  await first.getByLabel('Color property').selectOption({ label: 'Off board' });
  await first.getByLabel('Color operator').selectOption('before');
  await expect(first.getByLabel('Date mode')).toHaveValue('today');
  await pick(page, 1, 'Gray');
  await expect(first.getByLabel('Apply color to')).toHaveValue('row');
  await isColored(row(page, 'gone'), GRAY);
  for (const title of ['now', 'next', 'open']) await isColored(row(page, title), plain);
  const rule = { when: { propertyId: x.off, op: 'before', value: { $today: true } }, color: 'gray', target: 'row' };
  await expect.poll(x.saved).toEqual([rule]);

  await page.reload();
  await page.getByRole('tab', { name: 'Journey' }).click();
  await isColored(row(page, 'gone'), GRAY);
  await isColored(row(page, 'next'), plain);

  // A day that is changed changes the color at once, without a reload.
  await row(page, 'gone').getByRole('gridcell').nth(1).click();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await isColored(row(page, 'gone'), plain);

  await openPanel(page);
  await setting(page, 1).getByRole('button', { name: 'Remove color setting' }).click();
  await expect(panel(page).getByRole('button', { name: 'New color setting' })).toBeVisible();
  await expect.poll(x.saved).toEqual([]);
});

test('the highest setting that fits wins, a cell has its own color, and settings trade places with the keyboard', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const x = await mentees(page, desk);
  const more = (n: number, color: string, target: string) => ({ when: { propertyId: x.size, op: 'gt', value: n }, color, target });
  await desk.patch(`/views/${x.view}`, { merge: { colorRules: [more(3, 'red', 'row'), more(1, 'gray', 'row'), more(2, 'yellow', 'property')], frozenColumns: 1 } });
  await desk.openInBrowser(page, 'Mentees');
  await page.getByRole('tab', { name: 'Journey' }).click();
  await isColored(row(page, 'open'), RED);
  await isColored(row(page, 'now'), GRAY);
  await isColored(row(page, 'next'), GRAY);
  const size = (title: string) => row(page, title).getByRole('gridcell').nth(2);
  await isColored(size('next'), YELLOW);
  await isColored(size('open'), YELLOW);
  await isColored(size('now'), 'rgba(0, 0, 0, 0)');
  await isColored(row(page, 'next').getByRole('gridcell').first(), GRAY); // a frozen column has the color of its row
  await row(page, 'next').getByRole('gridcell').first().hover();
  await isColored(row(page, 'next').getByRole('gridcell').first().locator('.db-cell-inner'), GRAY); // pointed at as well

  await openPanel(page);
  await expect(panel(page)).toContainText('The highest setting that fits wins.');
  const handle = (n: number) => setting(page, n).getByRole('button', { name: `Reorder color setting ${n}` });
  await handle(1).focus();
  await page.keyboard.press('ArrowDown');
  await expect(handle(2)).toBeFocused();
  await isColored(row(page, 'open'), GRAY);
  await handle(2).dragTo(setting(page, 1));
  await isColored(row(page, 'open'), RED);
  await expect.poll(x.saved).toEqual([more(3, 'red', 'row'), more(1, 'gray', 'row'), more(2, 'yellow', 'property')]);

  await setting(page, 3).getByLabel('Apply color to').selectOption('row');
  await panel(page).getByRole('button', { name: 'Add another' }).click();
  await expect(setting(page, 4)).toBeVisible();
  await isColored(size('next'), 'rgba(0, 0, 0, 0)');
});

test('a board, a calendar and a timeline color the card, the entry and the bar', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const x = await mentees(page, desk);
  const done = await desk.property(x.db, 'Done', 'checkbox');
  const colorRules = [{ when: { propertyId: x.off, op: 'on_or_before', value: { $today: true } }, color: 'red', target: 'row' }];
  await desk.view(x.db, 'Cards', 'board', { groupBy: { propertyId: done }, colorRules });
  await desk.view(x.db, 'Month', 'calendar', { calendar: { datePropertyId: x.off }, colorRules });
  await desk.view(x.db, 'Bars', 'timeline', { timeline: { startPropertyId: x.off }, colorRules });
  await desk.openInBrowser(page, 'Mentees');
  for (const [view, item] of [['Cards', '.db-board-card'], ['Month', '.db-cal-chip'], ['Bars', '.db-timeline-bar']] as const) {
    await page.getByRole('tab', { name: view }).click();
    const entry = (title: string) => page.locator(item).filter({ hasText: title });
    await isColored(entry('now'), RED);
    if (view === 'Cards') expect(await background(entry('open'))).not.toBe(RED);
    await openPanel(page);
    await expect(setting(page, 1)).toBeVisible();
    await expect(panel(page).getByLabel('Apply color to')).toHaveCount(0); // only a table has cells
    await page.keyboard.press('Escape');
  }
});

test('somebody who only reads sees the colors and the settings, and cannot change them', async ({ page, request, browser }) => {
  const desk = await Desk.open(request);
  const x = await mentees(page, desk);
  await desk.patch(`/views/${x.view}`, { merge: { colorRules: [{ when: { propertyId: x.size, op: 'eq', value: 1 }, color: 'gray', target: 'row' }] } });
  const reader = await newUser(request, 'Reader');
  await desk.post('/invites', { workspaceId: desk.workspaceId, email: reader.email, role: 'viewer' });
  await acceptWorkspaceInviteFromInbox(request, reader);
  await desk.openInBrowser(page, 'Mentees');
  const theirs = await (await browser.newContext()).newPage();
  await loginViaUi(theirs, reader);
  await theirs.goto(page.url());
  await theirs.getByRole('tab', { name: 'Journey' }).click();
  await isColored(row(theirs, 'gone'), GRAY);
  await openPanel(theirs);
  await expect(setting(theirs, 1).getByLabel('Color property')).toBeDisabled();
  await expect(setting(theirs, 1).getByRole('button', { name: 'Remove color setting' })).toBeDisabled();
  await expect(panel(theirs).getByRole('button', { name: 'Add another' })).toHaveCount(0);
});
