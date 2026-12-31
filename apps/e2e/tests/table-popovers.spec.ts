import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Wave 0: every database popover must stay inside the window at common widths. Before the popover layer the Filter popover
// opened at x = -23 under the sidebar (1440 wide) and the date editor was cut off by the table's right edge.

async function createProjectsTemplate(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' }).or(page.getByLabel('Page title')).first()).toBeVisible();
  await expect(page.getByText('Website refresh')).toBeVisible();
}

async function expectInsideWindow(page: Page, locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const size = page.viewportSize();
  if (!box || !size) throw new Error('no layout box');
  expect(box.x, 'left edge inside the window').toBeGreaterThanOrEqual(0);
  expect(box.y, 'top edge inside the window').toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, 'right edge inside the window').toBeLessThanOrEqual(size.width);
  expect(box.y + box.height, 'bottom edge inside the window').toBeLessThanOrEqual(size.height);
}

for (const width of [1280, 1440, 1920]) {
  test(`filter, sort and date popovers stay inside a ${width} px window`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const user = await newUser(request);
    await loginViaUi(page, user);
    await createProjectsTemplate(page);

    for (const name of ['Filter', 'Sort', 'Group', 'Properties']) {
      await page.getByRole('button', { name, exact: true }).click();
      await expectInsideWindow(page, page.locator('.db-popover').first());
      await page.keyboard.press('Escape');
      await expect(page.locator('.db-popover')).toHaveCount(0);
    }

    // The Dates cell is the fifth column of the first row.
    await page.locator('[data-cell="0-4"]').click();
    await expectInsideWindow(page, page.getByRole('dialog', { name: 'Edit date' }));
  });
}
