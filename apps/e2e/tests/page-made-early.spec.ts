import { loginViaUi, newUser } from '../helpers.ts';
import { expect, test } from './fixtures.ts';

// 31 December 2026: "New page" was clicked while the list of pages was still on its way. The list was read before the page
// existed, and when it came it took the new page off the screen and out of the sidebar, until a reload.

for (const button of ['New page', 'New private page']) {
  test(`a page made with "${button}" while the list of pages is on its way stays open and in the sidebar`, async ({ page, request }) => {
    await loginViaUi(page, await newUser(request));
    let arrive = () => {};
    const held = new Promise<void>((resolve) => (arrive = resolve));
    let asked = 0;
    await page.route('**/api/pages?*', async (route) => {
      if (++asked > 1) return route.fallback();
      const answer = await route.fetch(); // read before the new page exists
      await held;
      await route.fulfill({ response: answer });
    });
    await page.goto('/');
    const names = page.locator('.sidebar .page-name');
    await expect.poll(() => asked).toBe(1);
    const main = page.getByRole('main');
    await (button === 'New page' ? main : page.locator('.sidebar')).getByRole('button', { name: button, exact: true }).click();
    const title = page.getByLabel('Page title');
    await expect(title).toHaveValue('');
    await expect(names.filter({ hasText: 'Getting started' })).toHaveCount(0); // the list has not come yet

    arrive();
    await expect(names.filter({ hasText: 'Getting started' })).toHaveCount(1);
    await title.fill('Made early');
    await title.press('Enter');
    await expect(names.filter({ hasText: 'Made early' })).toHaveCount(1);
    await expect(names).toHaveCount(2);
  });
}
