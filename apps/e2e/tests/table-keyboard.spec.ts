import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser, type TestUser } from '../helpers.ts';

// Wave 1: the table works from the keyboard like a spreadsheet and like Notion. Type to start editing, Tab moves to the next
// cell and saves, Tab on the last cell adds a row and lands in its first cell, Enter on the last row adds a row too.
// Enter the data below without touching the mouse after the first cell is focused.

interface Row { id: string; title: string; values: Record<string, unknown> }

async function createKeyboardDatabase(request: APIRequestContext, user: TestUser): Promise<{ id: string; notes: string; qty: string }> {
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Keyboard' } })).json()) as { id: string };
  const prop = async (name: string, type: string) => {
    const res = await request.post(`/api/databases/${db.id}/properties`, { headers, data: { name, type } });
    expect(res.ok(), `create ${name}`).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  };
  const notes = await prop('Notes', 'text');
  const qty = await prop('Qty', 'number');
  const row = await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title: 'Seed' } });
  expect(row.ok()).toBeTruthy();
  return { id: db.id, notes, qty };
}

test('type, Tab, Enter fill a table from the keyboard and add rows at the end', async ({ page, request }) => {
  const user = await newUser(request);
  const db = await createKeyboardDatabase(request, user);
  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Keyboard' }).first().click();
  await expect(page.locator('[data-cell="0-0"]')).toBeVisible();

  // Columns start at a width that suits what they hold (a number column is narrower than a text column).
  const widthOf = async (name: string) => Math.round((await page.getByRole('columnheader', { name }).boundingBox())?.width ?? 0);
  expect(await widthOf('Notes')).toBe(220);
  expect(await widthOf('Qty')).toBe(120);

  const type = (text: string) => page.keyboard.type(text, { delay: 25 });
  await page.locator('[data-cell="0-0"]').focus();
  await type('Alpha');
  await page.keyboard.press('Tab');
  await type('first note');
  await page.keyboard.press('Tab');
  await type('12');
  await page.keyboard.press('Tab'); // last cell of the last row: adds a row, focus lands in its first cell
  await expect(page.locator('[data-cell="1-0"]')).toBeFocused();
  await type('Beta');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab'); // skip Notes
  await type('7');
  await page.keyboard.press('Enter'); // Enter on the last row saves and adds a row
  await expect(page.locator('[data-cell="2-2"]')).toBeFocused();

  const headers = { authorization: `Bearer ${user.accessToken}` };
  await expect.poll(async () => {
    const res = await request.get(`/api/databases/${db.id}/rows?limit=50`, { headers });
    const rows = ((await res.json()) as { items: Row[] }).items;
    return rows.map((r) => [r.title, r.values[db.notes] ?? null, r.values[db.qty] ?? null]);
  }).toEqual([
    ['Alpha', 'first note', 12],
    ['Beta', null, 7],
    ['', null, null],
  ]);
});
