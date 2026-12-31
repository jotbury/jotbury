import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Wave 1: the date editor saves the moment you pick or leave, like Notion's. There is no Apply button, a date typed or picked
// is already saved when you click away, and Esc closes the picker without losing what was picked.

test('a date is saved when you pick it or click away, with no Apply button', async ({ page, request }) => {
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Dates' } })).json()) as { id: string };
  const due = ((await (await request.post(`/api/databases/${db.id}/properties`, { headers, data: { name: 'Due', type: 'date' } })).json()) as { id: string }).id;
  expect((await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title: 'Seed' } })).ok()).toBeTruthy();

  const saved = async () => {
    const res = await request.get(`/api/databases/${db.id}/rows?limit=10`, { headers });
    return ((await res.json()) as { items: Array<{ values: Record<string, unknown> }> }).items[0].values[due] ?? null;
  };

  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Dates' }).first().click();
  await page.locator('[data-cell="0-1"]').click();
  const picker = page.getByRole('dialog', { name: 'Edit date' });
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Apply' })).toHaveCount(0);

  // Picking a date saves at once (the picker stays open so the end date can follow).
  const box = picker.getByRole('textbox', { name: 'Date', exact: true });
  await box.fill('2026-12-15');
  await box.press('Enter');
  await expect.poll(saved).toEqual({ start: '2026-12-15' });
  await expect(picker).toBeVisible();

  // The calendar: clicking a day saves it, and typed words work in the box.
  await picker.getByRole('button', { name: 'December 22, 2026' }).click();
  await expect.poll(saved).toEqual({ start: '2026-12-22' });
  await box.fill('Dec 24 2026');
  await box.press('Enter');
  await expect.poll(saved).toEqual({ start: '2026-12-24' });
  await box.fill('not a date');
  await box.press('Enter');
  await expect(picker.getByRole('alert')).toBeVisible();
  await expect.poll(saved).toEqual({ start: '2026-12-24' });

  // Changing it and clicking away saves the change and closes the picker.
  await box.fill('2026-12-20');
  await page.locator('.db-title-input, .db-title-heading').first().click({ force: true });
  await expect(picker).toHaveCount(0);
  await expect.poll(saved).toEqual({ start: '2026-12-20' });

  // Esc closes the picker and keeps the saved date.
  await page.locator('[data-cell="0-1"]').click();
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect.poll(saved).toEqual({ start: '2026-12-20' });
});
