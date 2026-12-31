import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Double-clicking a column's right edge fits it to its content (Notion and Excel behave this way), and the width is saved.

test('double-click on a column edge fits the column to what it holds', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Fit' } })).json()) as { id: string };
  const notes = ((await (await request.post(`/api/databases/${db.id}/properties`, { headers, data: { name: 'Notes', type: 'text' } })).json()) as { id: string }).id;
  const long = 'A long note that needs a wide column to be read in one line without wrapping';
  expect((await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title: 'Short', values: { [notes]: long } } })).ok()).toBeTruthy();

  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Fit' }).first().click();
  const header = page.getByRole('columnheader', { name: 'Notes' });
  await expect(header).toBeVisible();
  const before = Math.round((await header.boundingBox())?.width ?? 0);
  expect(before).toBe(220);

  await header.locator('.db-col-resizer').dblclick();
  await expect.poll(async () => Math.round((await header.boundingBox())?.width ?? 0)).toBeGreaterThan(before + 100);
  const after = Math.round((await header.boundingBox())?.width ?? 0);
  expect(after).toBeLessThanOrEqual(480);

  // The width is saved on the view (view changes are saved after a short pause): wait for the saved view, then a reload keeps it.
  await expect.poll(async () => {
    const res = await request.get(`/api/databases/${db.id}/views`, { headers });
    const views = (await res.json()) as Array<{ config: { propertyWidths?: Record<string, number> } }>;
    return views[0]?.config.propertyWidths?.[notes] ?? null;
  }).toBe(after);
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: 'Fit' }).first().click();
  await expect.poll(async () => Math.round((await page.getByRole('columnheader', { name: 'Notes' }).boundingBox())?.width ?? 0)).toBe(after);
});

test('a view change made just before leaving the page is not lost', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Flush' } })).json()) as { id: string };
  const notes = ((await (await request.post(`/api/databases/${db.id}/properties`, { headers, data: { name: 'Notes', type: 'text' } })).json()) as { id: string }).id;
  expect((await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title: 'Row', values: { [notes]: 'A long note that needs a wide column to be read in one line without wrapping' } } })).ok()).toBeTruthy();

  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Flush' }).first().click();
  const header = page.getByRole('columnheader', { name: 'Notes' });
  await expect(header).toBeVisible();
  await header.locator('.db-col-resizer').dblclick();
  await expect.poll(async () => Math.round((await header.boundingBox())?.width ?? 0)).toBeGreaterThan(300);
  await page.reload(); // inside the 280 ms save pause

  await expect.poll(async () => {
    const res = await request.get(`/api/databases/${db.id}/views`, { headers });
    const views = (await res.json()) as Array<{ config: { propertyWidths?: Record<string, number> } }>;
    return views[0]?.config.propertyWidths?.[notes] ?? null;
  }).toBeGreaterThan(300);
});
