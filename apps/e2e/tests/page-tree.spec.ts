import { expect, test } from './fixtures.ts';
import { choosePageRowAction, createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('rename a page and add a sub-page; both show in the sidebar tree after reload', async ({
  page,
  request,
}) => {
  const user = await newUser(request);
  const initialTitle = uniqueTitle('Parent Initial');
  const renamedTitle = uniqueTitle('Parent Renamed');
  const subPageTitle = uniqueTitle('Child Subpage');

  await loginViaUi(page, user);
  await createPageViaUi(page, initialTitle);

  const parentRow = page.locator('.sidebar .page-row', { hasText: initialTitle });
  await choosePageRowAction(page, parentRow, 'Rename');

  const renameInput = page.locator('.sidebar input.page-rename');
  await expect(renameInput).toBeVisible();
  await renameInput.fill(renamedTitle);
  await renameInput.press('Enter');

  const renamedRow = page.locator('.sidebar .page-row', { hasText: renamedTitle });
  await expect(renamedRow).toBeVisible();

  await renamedRow.hover();
  await renamedRow.getByRole('button', { name: 'Add sub-page' }).click();

  const subTitleInput = page.getByLabel('Page title');
  await expect(subTitleInput).toHaveValue('');
  await subTitleInput.fill(subPageTitle);
  await subTitleInput.press('Enter');

  await expect(page.locator('.sidebar .page-name', { hasText: subPageTitle })).toBeVisible();

  await page.reload();
  await expect(page.locator('.sidebar .page-name', { hasText: renamedTitle })).toBeVisible();
  await expect(page.locator('.sidebar .page-name', { hasText: subPageTitle })).toBeVisible();
});
