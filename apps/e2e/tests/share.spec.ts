import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('share a page via the share UI and open the public link in a fresh context', async ({
  page,
  browser,
  request,
}) => {
  const user = await newUser(request);
  const title = uniqueTitle('Shared Public Page');
  const bodyText = `Public content ${Date.now()}`;

  await loginViaUi(page, user);
  await createPageViaUi(page, title);

  await page.locator('.ProseMirror').click();
  await page.keyboard.type(bodyText);

  const wsRes = await request.get('/api/workspaces', {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  const workspaces = (await wsRes.json()) as Array<{ id: string }>;
  const pagesRes = await request.get(`/api/pages?workspaceId=${workspaces[0].id}&all=1`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  const pages = (await pagesRes.json()) as Array<{ id: string; title: string }>;
  const created = pages.find((p) => p.title === title);
  expect(created).toBeDefined();

  await expect
    .poll(
      async () => {
        const blocksRes = await request.get(`/api/pages/${created!.id}/blocks`, {
          headers: { Authorization: `Bearer ${user.accessToken}` },
        });
        if (!blocksRes.ok()) return '';
        return blocksRes.text();
      },
      { timeout: 10_000 },
    )
    .toContain(bodyText);

  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share page' });
  await expect(dialog).toBeVisible();

  await dialog.getByRole('tab', { name: 'Publish' }).click();
  await dialog.getByRole('switch', { name: 'Share to web' }).click();

  const shareLinkInput = dialog.getByLabel('Share link');
  await expect(shareLinkInput).toBeVisible();
  const shareUrl = await shareLinkInput.inputValue();
  expect(shareUrl).toContain('/p/');

  const anonContext = await browser.newContext();
  try {
    const anonPage = await anonContext.newPage();
    await anonPage.goto(shareUrl);

    await expect(anonPage.getByText('Shared view')).toBeVisible();
    await expect(anonPage.getByRole('heading', { name: title })).toBeVisible();
    await expect(anonPage.locator('.ProseMirror')).toContainText(bodyText);
    await expect(anonPage.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');

    await expect(anonPage.getByRole('button', { name: 'Compose' })).not.toBeVisible();
    await expect(anonPage.getByRole('button', { name: 'Share' })).not.toBeVisible();
    await expect(anonPage.locator('.editor-toolbar')).not.toBeVisible();
  } finally {
    await anonContext.close();
  }
});
