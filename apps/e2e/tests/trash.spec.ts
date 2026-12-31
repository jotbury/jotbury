import { expect, test } from './fixtures.ts';
import {
  choosePageRowAction,
  createPageViaUi,
  expireStoredAccess,
  loginViaUi,
  newUser,
  readSession,
  uniqueTitle,
} from '../helpers.ts';

test('delete a page -> appears in Trash -> restore -> back in the sidebar', async ({
  page,
  request,
}) => {
  const user = await newUser(request);
  const title = uniqueTitle('Trashable Page');

  await loginViaUi(page, user);
  await createPageViaUi(page, title);

  const row = page.locator('.sidebar .page-row', { hasText: title });
  await choosePageRowAction(page, row, 'Delete');

  await expect(page.locator('.sidebar .page-name', { hasText: title })).not.toBeVisible();

  await page.locator('.sidebar').getByRole('button', { name: 'Trash', exact: true }).click();
  const trashRegion = page.getByRole('region', { name: 'Trash' });
  await expect(trashRegion).toBeVisible();

  const trashRow = trashRegion.locator('.trash-row', { hasText: title });
  await expect(trashRow).toBeVisible();
  await trashRow.getByRole('button', { name: 'Restore' }).click();

  await expect(trashRow).not.toBeVisible();
  await expect(page.locator('.sidebar .page-name', { hasText: title })).toBeVisible();
});

// Production bug 2026-12-17: the access token lives 15 minutes and the web app never renewed it, so a user who came
// back to an open tab and opened Trash got "unauthorized" instead of the pages they had deleted.
test('after the access token expires, Trash still lists the deleted page and restores it', async ({ page, request }) => {
  const user = await newUser(request);
  const title = uniqueTitle('Expired Session Page');

  await loginViaUi(page, user);
  await createPageViaUi(page, title);
  const row = page.locator('.sidebar .page-row', { hasText: title });
  await choosePageRowAction(page, row, 'Delete');
  await expect(page.locator('.sidebar .page-name', { hasText: title })).not.toBeVisible();

  const refreshes: number[] = [];
  page.on('response', (res) => {
    if (res.url().endsWith('/api/auth/refresh')) refreshes.push(res.status());
  });

  const expired = await expireStoredAccess(page);
  // The doctored token really is refused, so the test cannot pass without a renewal.
  const direct = await request.get('/api/auth/me', { headers: { authorization: `Bearer ${expired}` } });
  expect(direct.status()).toBe(401);

  await page.locator('.sidebar').getByRole('button', { name: 'Trash', exact: true }).click();
  const trashRegion = page.getByRole('region', { name: 'Trash' });
  await expect(trashRegion).toBeVisible();
  const trashRow = trashRegion.locator('.trash-row', { hasText: title });
  await expect(trashRow).toBeVisible();
  await expect(trashRegion.getByRole('alert')).toHaveCount(0);
  expect(refreshes).toEqual([200]);
  // The renewed token replaced the expired one.
  expect((await readSession(page))?.access).not.toBe(expired);

  await trashRow.getByRole('button', { name: 'Restore' }).click();
  await expect(trashRow).not.toBeVisible();
  await expect(page.locator('.sidebar .page-name', { hasText: title })).toBeVisible();
});
