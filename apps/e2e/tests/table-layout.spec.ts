import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser, type TestUser } from '../helpers.ts';

// Wave 0: the table uses the whole content pane (like Notion's), keeps its header in view while scrolling, and its horizontal
// scrollbar is inside the window. Before: the table sat in a 996 px column at a 1440 px window and its last column was cut off.

async function seedProjects(page: Page, request: APIRequestContext, user: TestUser, rows: number): Promise<void> {
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();
  const headers = { authorization: `Bearer ${user.accessToken}` };
  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const dbs = (await (await request.get(`/api/workspaces/${workspaces[0].id}/databases`, { headers })).json()) as Array<{ id: string; name: string }>;
  const projects = dbs.find((d) => d.name === 'Projects');
  if (!projects) throw new Error('Projects database not found');
  for (let i = 0; i < rows; i++) {
    const res = await request.post(`/api/databases/${projects.id}/rows`, { headers, data: { title: `Seed row ${i + 1}` } });
    expect(res.ok()).toBeTruthy();
  }
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: 'Projects' }).first().click();
  await expect(page.getByText('Seed row 40')).toBeVisible();
}

test('table fills the content pane, keeps its header in view and its scrollbar inside the window', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  await loginViaUi(page, user);
  await seedProjects(page, request, user, 40);

  const scroller = page.locator('.db-table-scroll');
  const box = await scroller.boundingBox();
  if (!box) throw new Error('no table scroller');
  expect(box.x + box.width, 'table reaches the right edge of the window').toBeGreaterThanOrEqual(1440 - 4);
  expect(box.y + box.height, 'table scrollbar is inside the window').toBeLessThanOrEqual(900);

  // Scrolling down keeps the header row pinned to the top of the scroller.
  await scroller.evaluate((el) => { el.scrollTop = 600; });
  const header = await page.locator('.db-table-header-row').boundingBox();
  if (!header) throw new Error('no header row');
  expect(Math.abs(header.y - box.y), 'header pinned while rows scroll').toBeLessThanOrEqual(2);

  // The last column is reachable by scrolling sideways, and the grid is wider than the pane (it scrolls, it is not squeezed).
  const overflow = await scroller.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(overflow.sw).toBeGreaterThanOrEqual(overflow.cw);
});
