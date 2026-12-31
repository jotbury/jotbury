import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// A saved cell puts its row where the sort and the filter want it, without a reload. What is typed after that goes into the
// same row, wherever it has moved to.

const COLUMNS = ['Name', 'Due', 'Note', 'More'];

async function sortedTable(page: Page, request: APIRequestContext) {
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const post = async (url: string, data: unknown) => {
    const res = await request.post(`/api${url}`, { headers, data });
    expect(res.ok(), url).toBeTruthy();
    return res.json();
  };
  const [ws] = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await post(`/workspaces/${ws.id}/databases`, { name: 'Dates' })) as { id: string };
  const due = ((await post(`/databases/${db.id}/properties`, { name: 'Due', type: 'date' })) as { id: string }).id;
  const note = ((await post(`/databases/${db.id}/properties`, { name: 'Note', type: 'text' })) as { id: string }).id;
  const more = ((await post(`/databases/${db.id}/properties`, { name: 'More', type: 'text' })) as { id: string }).id;
  for (const [title, start] of [['A', '2027-01-01'], ['B', '2027-02-01'], ['C', '2027-03-01'], ['New', null]] as const) {
    await post(`/databases/${db.id}/rows`, { title, values: start ? { [due]: { start } } : {} });
  }
  const [view] = (await (await request.get(`/api/databases/${db.id}/views`, { headers })).json()) as Array<{ id: string; config: object }>;
  const settings = async (more: object) => {
    const res = await request.patch(`/api/views/${view.id}`, { headers, data: { config: { ...view.config, propertyOrder: undefined, ...more } } });
    expect(res.ok()).toBeTruthy();
  };
  await settings({ sorts: [{ propertyId: due, direction: 'asc' }] });
  const stored = async () => {
    const items = ((await (await request.get(`/api/databases/${db.id}/rows?limit=20`, { headers })).json()) as { items: Array<{ title: string; values: Record<string, unknown> }> }).items;
    return Object.fromEntries(items.map((r) => [r.title, { due: (r.values[due] as { start: string } | null)?.start ?? null, note: r.values[note] ?? null, more: r.values[more] ?? null }]));
  };
  const open = async () => {
    await loginViaUi(page, user);
    await page.locator('.sidebar .page-name', { hasText: 'Dates' }).first().click();
    await expect(page.locator('[data-cell="3-0"]')).toBeVisible();
  };
  return { due, note, settings, stored, open };
}

const cell = (page: Page, row: number, column: string) => page.locator(`[data-cell="${row}-${COLUMNS.indexOf(column)}"]`);
const names = async (page: Page) => (await page.locator('[data-cell$="-0"]').allInnerTexts()).map((t) => t.trim().split('\n')[0]);

test('a row moves to its place when its date is saved and the date is closed', async ({ page, request }) => {
  const table = await sortedTable(page, request);
  await table.open();
  await expect.poll(() => names(page)).toEqual(['A', 'B', 'C', 'New']);

  await cell(page, 3, 'Due').click();
  const picker = page.getByRole('dialog', { name: 'Edit date' });
  const box = picker.getByRole('textbox', { name: 'Date', exact: true });
  await box.fill('2027-01-15');
  await box.press('Enter');
  await expect.poll(async () => (await table.stored()).New.due).toBe('2027-01-15');
  await expect(picker).toBeVisible();
  expect(await names(page), 'while the date is open the row stays').toEqual(['A', 'B', 'C', 'New']);
  await page.keyboard.press('Escape');
  await expect.poll(() => names(page)).toEqual(['A', 'New', 'B', 'C']);
});

for (const held of [true, false]) {
  test(`what is typed after Tab goes into the same row, ${held ? 'also when it moves in the middle of a word' : 'after it has moved'}`, async ({ page, request }) => {
    const table = await sortedTable(page, request);
    await table.settings({ sorts: [{ propertyId: table.note, direction: 'desc' }] });
    await table.open();
    const moves = (await names(page))[2];
    let release = () => {};
    let asked = 0;
    const wait = new Promise<void>((done) => (release = done));
    await page.route('**/api/views/*/rows*', async (route) => {
      asked += 1;
      if (held) await wait;
      await route.continue();
    });
    await cell(page, 2, 'Note').click();
    await page.keyboard.press('Escape');
    await page.keyboard.type('zzz');
    await page.keyboard.press('Tab');
    await expect.poll(() => asked).toBeGreaterThan(0);
    if (!held) await expect.poll(async () => (await names(page))[0]).toBe(moves);
    await page.keyboard.type('half ');
    release();
    await expect.poll(async () => (await names(page))[0]).toBe(moves);
    await page.keyboard.type('done');
    await page.keyboard.press('Tab');
    await expect.poll(async () => (await table.stored())[moves]).toMatchObject({ note: 'zzz', more: 'half done' });
    const others = Object.entries(await table.stored()).filter(([title]) => title !== moves);
    expect(others.map(([, r]) => [r.note, r.more])).toEqual([[null, null], [null, null], [null, null]]);
  });
}

test('a row that no longer meets the filter leaves the view once the cell is closed', async ({ page, request }) => {
  const table = await sortedTable(page, request);
  await table.settings({ sorts: [{ propertyId: table.due, direction: 'asc' }], filter: { op: 'before', propertyId: table.due, value: '2027-06-01' } });
  await table.open().catch(() => undefined);
  await expect.poll(() => names(page)).toEqual(['A', 'B', 'C']);
  await cell(page, 1, 'Due').click();
  const box = page.getByRole('dialog', { name: 'Edit date' }).getByRole('textbox', { name: 'Date', exact: true });
  await box.fill('2027-09-01');
  await box.press('Enter');
  await page.keyboard.press('Escape');
  await expect.poll(() => names(page)).toEqual(['A', 'C']);
  await expect.poll(async () => (await table.stored()).B.due).toBe('2027-09-01');
});
