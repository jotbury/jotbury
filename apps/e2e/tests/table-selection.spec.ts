import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Wave 2 (approved design): Esc on a focused cell selects its row; a bar says "1 selected" with Delete; Delete or Backspace on a
// selected row deletes it (to Trash), and the bar goes away.

test('Esc selects a row, the bar deletes it, Backspace deletes the next', async ({ page, request }) => {
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const db = (await (await request.post(`/api/workspaces/${workspaces[0].id}/databases`, { headers, data: { name: 'Selection' } })).json()) as { id: string };
  for (const title of ['Row A', 'Row B', 'Row C']) {
    expect((await request.post(`/api/databases/${db.id}/rows`, { headers, data: { title } })).ok()).toBeTruthy();
  }
  const titles = async () => {
    const res = await request.get(`/api/databases/${db.id}/rows?limit=50`, { headers });
    return ((await res.json()) as { items: Array<{ title: string }> }).items.map((r) => r.title);
  };

  await loginViaUi(page, user);
  await page.locator('.sidebar .page-name', { hasText: 'Selection' }).first().click();
  await expect(page.locator('[data-cell="2-0"]')).toBeVisible();

  const bar = page.getByRole('toolbar', { name: 'Selection' });
  await expect(bar).toHaveCount(0);
  await page.locator('[data-cell="1-0"]').focus();
  await page.keyboard.press('Escape');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('1 selected');

  // The Delete button removes the selected row (Row B) and the bar goes away.
  await bar.getByRole('button', { name: 'Delete selected row' }).click();
  await expect(bar).toHaveCount(0);
  await expect.poll(titles).toEqual(['Row A', 'Row C']);
  // Focus moves to the nearest remaining row (Row B was second, so Row C is now second): wait for it before the next step.
  await expect(page.locator('[data-cell="1-0"]')).toBeFocused();

  // Backspace on a selected row deletes it too.
  await page.locator('[data-cell="0-0"]').focus();
  await page.keyboard.press('Escape');
  await expect(bar).toBeVisible();
  await page.keyboard.press('Backspace');
  await expect(bar).toHaveCount(0);
  await expect.poll(titles).toEqual(['Row C']);

  // Clear selection leaves the row alone.
  await page.locator('[data-cell="0-0"]').focus();
  await page.keyboard.press('Escape');
  await bar.getByRole('button', { name: 'Clear selection' }).click();
  await expect(bar).toHaveCount(0);
  await expect.poll(titles).toEqual(['Row C']);
});
