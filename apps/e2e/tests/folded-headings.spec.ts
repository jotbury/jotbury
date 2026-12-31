import type { Locator, Page } from '@playwright/test';
import { Desk } from './big-database.ts';
import { paragraph, text, type DocNode } from './editor-helpers.ts';
import { loginViaUi } from '../helpers.ts';
import { expect, test } from './fixtures.ts';
import { authz, bodyOf, expectEditable, expectFrozen, memberOf, newSafePage, openAs, storedDoc } from './live-page.ts';

// The arrow of a folded heading did nothing for whoever may only read the page, so they could not read what is below it.

const heading = (value: string, open: boolean): DocNode => ({
  type: 'heading',
  attrs: { level: 2, collapsible: true, open },
  content: [text(value)],
});
const DOC: DocNode[] = [heading('Folded', false), paragraph('below folded'), heading('Unfolded', true), paragraph('below unfolded')];

const arrow = (body: Locator, title: string) => body.locator('h2', { hasText: title }).first().getByRole('button');

/** Opens the folded heading and folds the other one; what is below follows. */
async function expectArrowsWork(body: Locator): Promise<void> {
  await expect(body.getByText('below folded')).toBeHidden();
  await expect(body.getByText('below unfolded')).toBeVisible();
  await arrow(body, 'Folded').click();
  await expect(body.getByText('below folded')).toBeVisible();
  await expect(arrow(body, 'Folded')).toHaveAttribute('aria-expanded', 'true');
  await arrow(body, 'Unfolded').click();
  await expect(body.getByText('below unfolded')).toBeHidden();
  await expect(arrow(body, 'Unfolded')).toHaveAttribute('aria-expanded', 'false');
}

test('a viewer opens and folds headings on their own screen, whatever is typed on the page meanwhile', async ({ page, request, browser }) => {
  const desk = await Desk.open(request);
  const plan = await newSafePage(request, desk.user, [paragraph('top'), ...DOC] as Parameters<typeof newSafePage>[2]);
  const before = await storedDoc(request, plan);
  const viewer = await memberOf(request, plan, 'viewer', 'Vera');
  await openAs(page, viewer, plan);
  await expectFrozen(page);
  await expectArrowsWork(bodyOf(page));
  expect(await storedDoc(request, plan)).toEqual(before);

  // Somebody else writes, and has the page as it is stored.
  const own = await (await browser.newContext()).newPage();
  await openAs(own, desk.user, plan);
  await expectEditable(own);
  await expect(bodyOf(own).getByText('below folded')).toBeHidden();
  await expect(bodyOf(own).getByText('below unfolded')).toBeVisible();
  await bodyOf(own).getByText('top', { exact: true }).click();
  await own.keyboard.type('xyz');
  await expect(bodyOf(page).getByText('xyz')).toBeVisible();
  await expect(bodyOf(page).getByText('below folded')).toBeVisible();
  await expect(bodyOf(page).getByText('below unfolded')).toBeHidden();

  // Folded again, and after a refresh the page is as it is stored.
  await arrow(bodyOf(page), 'Folded').click();
  await expect(bodyOf(page).getByText('below folded')).toBeHidden();
  await page.reload();
  await expectArrowsWork(bodyOf(page));

  // A heading that is opened for everybody is open here too.
  await arrow(bodyOf(page), 'Folded').click();
  await arrow(bodyOf(own), 'Folded').click();
  await expect(bodyOf(page).getByText('below folded')).toBeVisible();
  await expect.poll(async () => (await storedDoc(request, plan)).content![1].attrs?.open).toBe(true);
  expect((await storedDoc(request, plan)).content![3].attrs?.open).toBe(true);
  await own.context().close();
});

test('a visitor with a view link opens a folded heading; the version history shows all open, and folds them', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const plan = await newSafePage(request, desk.user, DOC as Parameters<typeof newSafePage>[2]);
  const before = await storedDoc(request, plan);
  const share = await request.post(`/api/pages/${plan.id}/share`, { headers: authz(desk.user), data: { permission: 'view' } });
  await page.goto(`/p/${((await share.json()) as { token: string }).token}`);
  await expect(page.getByText('Shared view')).toBeVisible();
  await expectArrowsWork(bodyOf(page));

  await loginViaUi(page, desk.user);
  await page.goto(`/page/${plan.id}`);
  await expectEditable(page);
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Page history' }).click();
  const version = page.locator('.history-doc-preview .ProseMirror');
  await expect(version.getByText('below folded')).toBeVisible();
  await arrow(version, 'Folded').click();
  await expect(version.getByText('below folded')).toBeHidden();
  await expect(version.getByText('below unfolded')).toBeVisible();
  expect(await storedDoc(request, plan)).toEqual(before);
});

/** What the page does while it is not connected: nobody can write on it. */
const setEditable = (page: Page, editable: boolean) =>
  bodyOf(page).evaluate((el, to) => (el as unknown as { editor: { setEditable: (editable: boolean) => void } }).editor.setEditable(to), editable);

test('an editor who opened a heading while the page could not be edited folds it with one click afterwards', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const plan = await newSafePage(request, desk.user, DOC as Parameters<typeof newSafePage>[2]);
  await openAs(page, desk.user, plan);
  await expectEditable(page);
  const body = bodyOf(page);
  const inEditor = () => body.evaluate((el) => (el as unknown as { editor: { getJSON: () => unknown } }).editor.getJSON());
  const before = await inEditor();
  await setEditable(page, false);
  await expectArrowsWork(body);
  expect(await inEditor()).toEqual(before);
  await setEditable(page, true);
  await expect(body.getByText('below folded')).toBeVisible();
  await arrow(body, 'Folded').click();
  await expect(body.getByText('below folded')).toBeHidden();
  await arrow(body, 'Unfolded').click();
  await expect(body.getByText('below unfolded')).toBeVisible();
  // From here on it is stored for everybody, as before.
  await arrow(body, 'Folded').click();
  await arrow(body, 'Unfolded').click();
  await expect.poll(async () => (await storedDoc(request, plan)).content!.map(({ attrs }) => attrs?.open)).toEqual([true, undefined, false, undefined]);
});
