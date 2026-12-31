import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('quick switcher finds a page by title and opens it', async ({ page, request }) => {
  const user = await newUser(request);
  const targetTitle = uniqueTitle('Target Search');
  const otherTitle = uniqueTitle('Other Page');

  await loginViaUi(page, user);
  await createPageViaUi(page, targetTitle);
  await createPageViaUi(page, otherTitle);

  // Currently on otherTitle; open Quick Switcher via the sidebar search trigger.
  await page.getByRole('button', { name: 'Search pages (Cmd+K)' }).click();

  const dialog = page.getByRole('dialog', { name: 'Search pages' });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder('Search pages…').fill(targetTitle);

  const hit = dialog.getByRole('option', { name: new RegExp(targetTitle) });
  await expect(hit).toBeVisible();
  await hit.click();

  await expect(dialog).not.toBeVisible();
  await expect(page.getByLabel('Page title')).toHaveValue(targetTitle);
});
