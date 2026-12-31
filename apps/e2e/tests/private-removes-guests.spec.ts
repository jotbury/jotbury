import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser, serverHasGuests, uniqueTitle, type TestUser } from '../helpers.ts';
import { authz, bodyOf, expectEditable, expectLines, guestOf, line, newSafePage, openAs, type SafePage, shownLines, storedLines, typeLine } from './live-page.ts';

// Making a page private takes it away from its guests (2026-12-22). The dialog says so, and who it is, before the click;
// the guests are out at once, and what they had typed stays.

test.use({ viewport: { width: 1440, height: 900 } });

const BACK = 'To let them back in, invite them again.';

async function shared(request: APIRequestContext): Promise<{ owner: TestUser; plan: SafePage; sub: SafePage; guests: boolean }> {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Keep this text')]);
  const title = uniqueTitle('Details');
  const res = await request.post('/api/pages', { headers: authz(owner), data: { workspaceId: plan.workspaceId, title, parentId: plan.id } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return { owner, plan, sub: { ...plan, id: ((await res.json()) as { id: string }).id, title }, guests: await serverHasGuests(request, owner) };
}

async function invite(request: APIRequestContext, page: SafePage, email: string): Promise<void> {
  const res = await request.post(`/api/pages/${page.id}/guests`, { headers: authz(page.owner), data: { email, role: 'viewer' } });
  expect(res.ok(), await res.text()).toBeTruthy();
}

/** With guests off there is nobody to lose the page: that is checked instead. */
async function nobodyCanBeInvited(request: APIRequestContext, page: SafePage): Promise<void> {
  const res = await request.post(`/api/pages/${page.id}/guests`, { headers: authz(page.owner), data: { email: 'nobody@example.com', role: 'editor' } });
  expect(res.status(), 'guests are off').toBe(404);
}

async function openMoveDialog(page: Page, title: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Move “${title}”` });
  await expect(dialog.getByLabel('Destination')).toBeVisible();
  return dialog;
}

const choose = (dialog: Locator, label: string) => dialog.getByLabel('Destination').selectOption({ label });

async function visibilityOf(request: APIRequestContext, page: SafePage): Promise<string> {
  return ((await (await request.get(`/api/pages/${page.id}`, { headers: authz(page.owner) })).json()) as { visibility: string }).visibility;
}

/** The names and addresses in the Share window, opened for this and closed again. */
async function sharedWith(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const window = page.getByRole('dialog', { name: 'Share page' });
  await expect(window.getByText('Full access')).toBeVisible();
  const text = await window.getByRole('list', { name: 'People with access' }).innerText();
  await page.keyboard.press('Escape');
  await expect(window).toHaveCount(0);
  return text;
}

test('a guest is typing while the owner makes the page private: the dialog names who loses it, the guest is out at once, and what they typed stays', async ({ page, browser, request }) => {
  const { owner, plan, sub, guests } = await shared(request);
  if (!guests) return nobodyCanBeInvited(request, plan);
  const ann = await guestOf(request, plan, 'editor', 'Ann Example');
  await guestOf(request, sub, 'viewer', 'Ben Example');
  await invite(request, plan, `carol-${Date.now()}@example.com`);

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const theirs = await context.newPage();
  await Promise.all([openAs(page, owner, plan), loginViaUi(theirs, ann).then(() => theirs.goto(`/page/${plan.id}`))]);
  await expectEditable(page);
  await expectEditable(theirs);
  expect(await sharedWith(page)).toContain('Ann Example (guest)');

  const dialog = await openMoveDialog(page, plan.title);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await choose(dialog, 'Private (only you)');
  await expect(dialog.getByRole('alert')).toHaveText(
    new RegExp(`^2 guests will lose access to this page and its sub-pages: Ann Example, Ben Example\\. 1 open invite to this page and its sub-pages will be withdrawn: c\\*{3}@e\\*{3}\\.com\\. ${BACK}$`),
  );
  await choose(dialog, 'Workspace (all members)');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Move', exact: true })).toBeVisible();
  await choose(dialog, 'Private (only you)');

  // Ann types on until the page is gone from under their fingers. No spaces: a last one would be stored and not seen.
  await typeLine(theirs, 'Ann wrote this');
  let typing = true;
  const typesOn = (async () => {
    for (let i = 1; typing; i += 1) await theirs.keyboard.type(`-more${i}.`, { delay: 15 });
  })();
  await expect.poll(async () => (await shownLines(page)).join()).toContain('Ann wrote this-more1.');
  await dialog.getByRole('button', { name: 'Move and remove guests' }).click();
  await expect(dialog).toHaveCount(0);
  const atTheMove = await shownLines(page);
  await theirs.waitForTimeout(500);
  typing = false;
  await typesOn;

  await expect(page.getByText('The page is private now.'), 'the numbers were right').toHaveCount(0);
  expect([await visibilityOf(request, plan), await visibilityOf(request, sub)]).toEqual(['private', 'private']);
  expect(atTheMove).toHaveLength(2);
  expect(atTheMove[1]).toMatch(/^Ann wrote this-more1\./);
  await expectLines(request, plan, [page], atTheMove);
  expect(await sharedWith(page)).not.toMatch(/Ann Example|guest/i);
  // What Ann still types goes nowhere, and the page does not open again.
  await expectLines(request, plan, [page], atTheMove);
  const refused = theirs.waitForResponse((res) => new URL(res.url()).pathname === `/api/pages/${plan.id}`);
  await theirs.goto(`/page/${plan.id}`);
  expect((await refused).status()).toBe(404);
  await expect(theirs.getByText('Keep this text')).toHaveCount(0);
  // The owner goes on.
  await typeLine(page, 'Only mine now');
  await expect.poll(() => storedLines(request, plan)).toEqual([...atTheMove, 'Only mine now']);
  await context.close();
});

test('somebody else is invited while the dialog is open: they lose the page, too, and the owner is told how many it was', async ({ page, request }) => {
  const { owner, plan, guests } = await shared(request);
  if (!guests) return nobodyCanBeInvited(request, plan);
  await guestOf(request, plan, 'viewer', 'Ann Example');
  await openAs(page, owner, plan);
  const dialog = await openMoveDialog(page, plan.title);
  await choose(dialog, 'Private (only you)');
  await expect(dialog.getByRole('alert')).toHaveText(`1 guest will lose access to this page and its sub-pages: Ann Example. ${BACK}`);
  await guestOf(request, plan, 'viewer', 'Ben Example');
  await invite(request, plan, `dora-${Date.now()}@example.com`);

  await dialog.getByRole('button', { name: 'Move and remove guests' }).click();
  await expect(dialog).toHaveCount(0);
  const notice = page.getByRole('status').filter({ hasText: 'The page is private now.' });
  await expect(notice).toContainText('The page is private now. Its guests had changed in the meantime: 2 guests lost access, 1 open invite withdrawn.');
  await page.setViewportSize({ width: 375, height: 700 });
  const box = (await notice.boundingBox())!;
  expect(box.x, 'on a phone it keeps its distance from both edges').toBeGreaterThanOrEqual(20);
  expect(box.x + box.width).toBeLessThanOrEqual(355);
  await notice.getByRole('button', { name: 'Close' }).click();
  await expect(notice).toHaveCount(0);
  expect(await sharedWith(page)).not.toMatch(/Ann Example|Ben Example|guest/i);
});

test('a page without guests: the dialog is as it was, and so is the move', async ({ page, request }) => {
  const { owner, plan } = await shared(request);
  await openAs(page, owner, plan);
  await expect(bodyOf(page)).toBeVisible();
  const dialog = await openMoveDialog(page, plan.title);
  await choose(dialog, 'Private (only you)');
  await expect(dialog.locator('.modal-body')).toContainText('All sub-pages move together and inherit the new access.');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await visibilityOf(request, plan)).toBe('private');
  await expect(page.getByText('The page is private now.')).toHaveCount(0);
});
