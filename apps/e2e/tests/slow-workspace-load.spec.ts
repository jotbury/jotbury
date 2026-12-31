import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

// Regression: on a slow link the welcome screen renders before the workspace list arrives. Clicking
// "New page" in that gap used to do nothing (no active workspace yet), so the editor never opened.
test('New page works when the workspace list is slow to load', async ({ page, request }) => {
  const user = await newUser(request);
  const title = uniqueTitle('Slow Load');

  await page.route('**/api/workspaces', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await route.continue();
  });

  await loginViaUi(page, user);
  await createPageViaUi(page, title);
  await expect(page.getByLabel('Page title')).toHaveValue(title);
});
