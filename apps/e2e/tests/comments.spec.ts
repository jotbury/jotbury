import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('add a comment on a page, shows in the comments panel after reload', async ({
  page,
  request,
}) => {
  const user = await newUser(request);
  const title = uniqueTitle('Commented Page');
  const commentText = `E2E comment ${Date.now()}`;

  await loginViaUi(page, user);
  await createPageViaUi(page, title);

  await page.getByRole('button', { name: 'Toggle comments' }).click();
  const panel = page.getByRole('complementary', { name: 'Comments' });
  await expect(panel).toBeVisible();

  await panel.getByPlaceholder('Add a comment… Type @ to mention').fill(commentText);
  await panel.getByRole('button', { name: 'Comment', exact: true }).click();

  await expect(panel.getByText(commentText)).toBeVisible();

  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: title }).click();
  await page.getByRole('button', { name: 'Toggle comments' }).click();
  await expect(page.getByRole('complementary', { name: 'Comments' }).getByText(commentText)).toBeVisible();
});
