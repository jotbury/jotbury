import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser, uniqueTitle } from '../helpers.ts';

test('a shared table shows its rows and appears in the sidebar based on which pages are granted', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await newUser(request, 'Table Owner');
  const member = await newUser(request, 'Table Member');
  const as = (u: typeof owner) => ({ Authorization: `Bearer ${u.accessToken}` });
  const [workspace] = await (await request.get('/api/workspaces', { headers: as(owner) })).json();

  const invite = await request.post('/api/invites', {
    headers: as(owner),
    data: { workspaceId: workspace.id, email: member.email, role: 'editor' },
  });
  expect(invite.ok(), await invite.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, member);

  const parentTitle = uniqueTitle('Private parent');
  const tableTitle = uniqueTitle('Shared table');
  const row1Title = uniqueTitle('First item');
  const row2Title = uniqueTitle('Second item');

  const parentRes = await request.post(`/api/workspaces/${workspace.id}/pages`, {
    headers: as(owner),
    data: { title: parentTitle, visibility: 'private' },
  });
  expect(parentRes.ok(), await parentRes.text()).toBeTruthy();
  const { id: parentId } = await parentRes.json();

  const dbRes = await request.post(`/api/workspaces/${workspace.id}/databases`, {
    headers: as(owner),
    data: { name: tableTitle, parentId },
  });
  expect(dbRes.ok(), await dbRes.text()).toBeTruthy();
  const { id: databaseId, pageId: tablePageId } = await dbRes.json();

  for (const title of [row1Title, row2Title]) {
    const r = await request.post(`/api/databases/${databaseId}/rows`, { headers: as(owner), data: { title } });
    expect(r.ok(), await r.text()).toBeTruthy();
  }

  // Only the table is granted: it appears at the top level of the sidebar and shows both rows.
  const grantTable = await request.put(`/api/pages/${tablePageId}/access/grants`, {
    headers: as(owner),
    data: { userId: member.userId, role: 'viewer' },
  });
  expect(grantTable.ok(), await grantTable.text()).toBeTruthy();

  await loginViaUi(page, member);
  const sidebar = page.locator('.sidebar');
  await expect(sidebar.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(1);
  await expect(sidebar.locator('.page-row').filter({ hasText: parentTitle })).toHaveCount(0);

  await sidebar.locator('.page-row').filter({ hasText: tableTitle }).locator('.page-name').click();
  await expect(page.getByText(row1Title)).toBeVisible();
  await expect(page.getByText(row2Title)).toBeVisible();

  // Remove the table grant: after reload the table is gone from the sidebar.
  const revokeTable = await request.delete(`/api/pages/${tablePageId}/access/grants/${member.userId}`, { headers: as(owner) });
  expect(revokeTable.ok(), await revokeTable.text()).toBeTruthy();
  await page.reload();
  await expect(sidebar.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(0);

  // Parent only: parent is visible, table is not.
  const grantParent = await request.put(`/api/pages/${parentId}/access/grants`, {
    headers: as(owner),
    data: { userId: member.userId, role: 'viewer' },
  });
  expect(grantParent.ok(), await grantParent.text()).toBeTruthy();
  await page.reload();
  await expect(sidebar.locator('.page-row').filter({ hasText: parentTitle })).toHaveCount(1);
  await expect(sidebar.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(0);

  // Both shared: expand the parent to see the table, open it and verify both rows.
  const grantTableAgain = await request.put(`/api/pages/${tablePageId}/access/grants`, {
    headers: as(owner),
    data: { userId: member.userId, role: 'viewer' },
  });
  expect(grantTableAgain.ok(), await grantTableAgain.text()).toBeTruthy();
  await page.reload();
  const parentRow = sidebar.locator('.page-row').filter({ hasText: parentTitle }).first();
  await expect(parentRow).toBeVisible();
  await parentRow.getByRole('button', { name: 'Expand' }).click();
  const tableRow = sidebar.locator('.page-row').filter({ hasText: tableTitle }).first();
  await expect(tableRow).toBeVisible();
  await tableRow.locator('.page-name').click();
  await expect(page.getByText(row1Title)).toBeVisible();
  await expect(page.getByText(row2Title)).toBeVisible();
});

test('sharing a private table moves it between Private and Shared without reloading', async ({ browser, page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await newUser(request, 'Move Owner');
  const member = await newUser(request, 'Move Member');
  const as = (u: typeof owner) => ({ Authorization: `Bearer ${u.accessToken}` });
  const [workspace] = await (await request.get('/api/workspaces', { headers: as(owner) })).json();

  const invite = await request.post('/api/invites', {
    headers: as(owner),
    data: { workspaceId: workspace.id, email: member.email, role: 'editor' },
  });
  expect(invite.ok(), await invite.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, member);

  const tableTitle = uniqueTitle('Private table');
  const rowTitle = uniqueTitle('Row item');
  const dbRes = await request.post(`/api/workspaces/${workspace.id}/databases`, {
    headers: as(owner),
    data: { name: tableTitle },
  });
  expect(dbRes.ok(), await dbRes.text()).toBeTruthy();
  const { id: databaseId, pageId: tablePageId } = await dbRes.json();

  // Ensure the table page itself is private even if the database route defaults to workspace.
  const moveRes = await request.patch(`/api/pages/${tablePageId}/move-space`, {
    headers: as(owner),
    data: { visibility: 'private' },
  });
  expect(moveRes.ok(), await moveRes.text()).toBeTruthy();

  const rowRes = await request.post(`/api/databases/${databaseId}/rows`, { headers: as(owner), data: { title: rowTitle } });
  expect(rowRes.ok(), await rowRes.text()).toBeTruthy();

  await loginViaUi(page, owner);
  const sidebar = page.locator('.sidebar');
  const privateSection = sidebar.locator('.space-section').filter({ has: page.locator('.space-section-toggle', { hasText: /^Private$/ }) });
  const sharedSection = sidebar.locator('.space-section').filter({ has: page.locator('.space-section-toggle', { hasText: /^Shared$/ }) });

  await expect(privateSection.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(1);
  await expect(sharedSection).toHaveCount(0);

  await privateSection.locator('.page-row').filter({ hasText: tableTitle }).locator('.page-name').click();
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share page' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Private. Only you can open it.')).toBeVisible();

  await dialog.getByRole('textbox', { name: /Add (a member|people) by name or email/ }).fill(member.email);
  await dialog.getByRole('button', { name: 'Invite', exact: true }).click();

  await expect(dialog.getByText('Shared with 1 person. Private again when nobody is left.')).toBeVisible();
  await expect(sharedSection.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(1);
  await expect(privateSection.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(0);

  // Member sees it under Shared and can read its row.
  const memberContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberPage = await memberContext.newPage();
  try {
    await loginViaUi(memberPage, member);
    const memberShared = memberPage.locator('.sidebar .space-section').filter({ has: memberPage.locator('.space-section-toggle', { hasText: /^Shared$/ }) });
    await expect(memberShared.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(1);
    await memberShared.locator('.page-row').filter({ hasText: tableTitle }).locator('.page-name').click();
    await expect(memberPage.getByText(rowTitle)).toBeVisible();
  } finally {
    await memberContext.close();
  }

  // Owner removes access: without a reload it moves back to Private.
  await dialog.getByRole('button', { name: 'Remove access' }).click();
  await expect(dialog.getByText('Private. Only you can open it.')).toBeVisible();
  await expect(privateSection.locator('.page-row').filter({ hasText: tableTitle })).toHaveCount(1);
  await expect(sharedSection).toHaveCount(0);
});
