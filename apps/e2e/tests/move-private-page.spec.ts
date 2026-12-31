import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

// A private page moves only by its creator; an editor grant allows editing only and the server answers 403 to a move.
// The menus no longer offer "Move to" to someone it cannot work for.
test('an editor grantee on a private page is not offered "Move to"; its creator still is', async ({ page, request, browser }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await newUser(request, 'Move Owner');
  const editor = await newUser(request, 'Move Editor');
  const as = (u: typeof owner) => ({ Authorization: `Bearer ${u.accessToken}` });
  const [workspace] = await (await request.get('/api/workspaces', { headers: as(owner) })).json();
  const invite = await request.post('/api/invites', { headers: as(owner), data: { workspaceId: workspace.id, email: editor.email, role: 'editor' } });
  expect(invite.ok(), await invite.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, editor);

  const title = uniqueTitle('Private plan');
  const created = await request.post(`/api/workspaces/${workspace.id}/pages`, { headers: as(owner), data: { title, visibility: 'private' } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id } = await created.json();
  const grant = await request.put(`/api/pages/${id}/access/grants`, { headers: as(owner), data: { userId: editor.userId, role: 'editor' } });
  expect(grant.ok(), await grant.text()).toBeTruthy();
  const refused = await request.patch(`/api/pages/${id}/move-space`, { headers: as(editor), data: { visibility: 'workspace' } });
  expect(refused.status()).toBe(403);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const member = await context.newPage();
  for (const [who, view, offered] of [[editor, member, 0], [owner, page, 1]] as const) {
    await loginViaUi(view, who);
    const row = view.locator('.sidebar .page-row').filter({ hasText: title }).first();
    await row.locator('.page-name').click();
    await expect(view.getByRole('textbox', { name: 'Page title' })).toHaveValue(title);

    await view.getByRole('button', { name: 'Page options' }).click();
    await expect(view.getByRole('menuitem', { name: 'Page history' })).toBeVisible();
    await expect(view.getByRole('menuitem', { name: 'Move to', exact: true })).toHaveCount(offered);
    await view.keyboard.press('Escape');

    await row.click({ button: 'right' });
    await expect(view.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
    await expect(view.getByRole('menuitem', { name: 'Move to…' })).toHaveCount(offered);
    await view.keyboard.press('Escape');
  }
  await context.close();
});
