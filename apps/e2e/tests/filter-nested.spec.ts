import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Wave 3 (approved design): the filter editor edits nested groups and relative dates, and "Save for everyone" saves them to the view.

type Node = { and?: Node[]; or?: Node[]; propertyId?: string; op?: string; value?: unknown };

test('nested groups, rule menus and quick date ranges save to the view', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const user = await newUser(request);
  const headers = { authorization: `Bearer ${user.accessToken}` };
  await loginViaUi(page, user);
  await page.getByRole('button', { name: 'New from template' }).first().click();
  await page.getByRole('button', { name: 'Use template' }).click();
  await expect(page.getByText('Website refresh')).toBeVisible();

  const workspaces = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
  const dbs = (await (await request.get(`/api/workspaces/${workspaces[0].id}/databases`, { headers })).json()) as Array<{ id: string; name: string }>;
  const projects = dbs.find((d) => d.name === 'Projects');
  if (!projects) throw new Error('no Projects database');
  const savedFilter = async (): Promise<Node | null> => {
    const views = (await (await request.get(`/api/databases/${projects.id}/views`, { headers })).json()) as Array<{ config: { filter?: Node | null } }>;
    return views[0]?.config.filter ?? null;
  };
  const count = (n: Node | null): number => (!n ? 0 : n.and ? n.and.reduce((a, c) => a + count(c), 0) : n.or ? n.or.reduce((a, c) => a + count(c), 0) : 1);
  const depth = (n: Node | null): number => (!n ? 0 : n.and ? 1 + Math.max(0, ...n.and.map(depth)) : n.or ? 1 + Math.max(0, ...n.or.map(depth)) : 0);

  const save = async () => {
    await page.getByRole('button', { name: 'Save for everyone' }).click();
    await expect(page.getByRole('group', { name: 'Unsaved filter and sorting' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Filter', exact: true }).click(); // the editor has closed
  };

  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  const editor = page.getByRole('dialog', { name: 'Filter rows' });
  await expect(editor).toBeVisible();

  // One rule, then a group with its own rule inside it: two rules, two levels deep.
  await editor.getByRole('button', { name: /Add rule/ }).first().click();
  await expect(editor.getByLabel('Filter property')).toHaveCount(1);
  await editor.getByRole('button', { name: /Add group/ }).first().click();
  expect(await savedFilter(), 'nothing is saved by itself').toBeNull();
  await save();
  expect(count(await savedFilter())).toBe(2);
  expect(depth(await savedFilter())).toBe(2);

  // The rule menu deletes a rule; the group menu ungroups.
  await editor.getByRole('button', { name: 'Group options' }).first().click();
  await page.getByRole('menuitem', { name: 'Ungroup', exact: true }).click();
  await save();
  expect(depth(await savedFilter())).toBe(1);
  expect(count(await savedFilter())).toBe(2);
  await editor.getByRole('button', { name: 'Rule options' }).first().click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click({ timeout: 5000 });
  await save();
  expect(count(await savedFilter())).toBe(1);

  // A quick date range adds a group of two rules with the relative day-offset token saved on the view.
  await editor.getByLabel('Add date range').selectOption({ label: 'Past 7 days' });
  await save();
  expect(count(await savedFilter())).toBe(3);
  const f = await savedFilter();
  expect(JSON.stringify(f)).toContain('"offsetDays":-7');
  expect(JSON.stringify(f)).toContain('"$today":true');

  // The chip under the toolbar counts every rule, including those inside groups.
  await page.keyboard.press('Escape');
  await expect(page.locator('.db-chips').getByRole('button', { name: '3 rules' })).toBeVisible();
});
