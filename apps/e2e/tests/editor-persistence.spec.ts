import { expect, test } from './fixtures.ts';
import { createPageViaUi, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('create a page, type text in the editor, reload, text persisted', async ({
  page,
  request,
}) => {
  const user = await newUser(request);
  const title = uniqueTitle('Persisted Page');
  const bodyText = `Body content ${Date.now()}`;

  await loginViaUi(page, user);
  await createPageViaUi(page, title);

  const editor = page.locator('.ProseMirror');
  await editor.click();
  await page.keyboard.type(bodyText);

  // Poll the API until the document block contains our typed text (works for both Yjs collab and REST fallback).
  const wsRes = await request.get('/api/workspaces', {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  expect(wsRes.ok()).toBe(true);
  const workspaces = (await wsRes.json()) as Array<{ id: string }>;
  const pagesRes = await request.get(`/api/pages?workspaceId=${workspaces[0].id}&all=1`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  expect(pagesRes.ok()).toBe(true);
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

  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: title }).click();
  await expect(page.locator('.ProseMirror')).toContainText(bodyText);
});
