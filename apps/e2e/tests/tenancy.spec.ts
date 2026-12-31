import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('user B cannot access user A page via API or browser UI', async ({ page, request }) => {
  const userA = await newUser(request, 'User A');
  const userB = await newUser(request, 'User B');
  const secretTitle = uniqueTitle('Secret Tenant A Page');

  const wsRes = await request.get('/api/workspaces', {
    headers: { Authorization: `Bearer ${userA.accessToken}` },
  });
  expect(wsRes.ok()).toBe(true);
  const workspacesA = (await wsRes.json()) as Array<{ id: string }>;

  const createRes = await request.post('/api/pages', {
    headers: { Authorization: `Bearer ${userA.accessToken}` },
    data: { workspaceId: workspacesA[0].id, title: secretTitle },
  });
  expect(createRes.ok()).toBe(true);
  const pageA = (await createRes.json()) as { id: string };

  // Sanity: user A can read it, so the 404 for B below is about isolation and not a bad id.
  const aApiRes = await request.get(`/api/pages/${pageA.id}`, {
    headers: { Authorization: `Bearer ${userA.accessToken}` },
  });
  expect(aApiRes.status()).toBe(200);

  // Direct API request by User B must return 404.
  const bApiRes = await request.get(`/api/pages/${pageA.id}`, {
    headers: { Authorization: `Bearer ${userB.accessToken}` },
  });
  expect(bApiRes.status()).toBe(404);

  // User B's UI: the page is absent from the sidebar and from search, and its unshared public URL is not found.
  await loginViaUi(page, userB);
  await expect(page.locator('.sidebar .page-name', { hasText: secretTitle })).toHaveCount(0);

  await expect(page.getByRole('button', { name: 'New database' })).toBeVisible();
  await page.getByRole('button', { name: 'Search pages (Cmd+K)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Search pages' });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder('Search pages…').fill(secretTitle);
  await expect(dialog.getByText('No pages found')).toBeVisible();
  await expect(dialog.getByText(secretTitle)).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.goto(`/p/${pageA.id}`);
  await expect(page.getByRole('heading', { name: 'Link not found' })).toBeVisible();
  await expect(page.getByText(secretTitle)).toHaveCount(0);
});
