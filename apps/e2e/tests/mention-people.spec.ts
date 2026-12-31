import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { countRefusals, createDocPage, expectAccepted, paragraph, savedDoc, workspaceIdOf } from './editor-helpers.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser, type TestUser } from '../helpers.ts';

// The @ menu offers the people of the workspace the open page belongs to, whatever this browser did before.

const SAVED_WORKSPACE = 'jotbury.activeWorkspaceId';

/** `owner` invites `user` into the workspace. */
async function join(request: APIRequestContext, owner: TestUser, workspaceId: string, user: TestUser): Promise<void> {
  const invited = await request.post('/api/invites', {
    headers: { Authorization: `Bearer ${owner.accessToken}` },
    data: { workspaceId, email: user.email, role: 'editor' },
  });
  expect(invited.ok(), await invited.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, user);
}

/** Two people sharing the first one's workspace, and a page of it. */
async function team(request: APIRequestContext) {
  const owner = await newUser(request, 'Mona Owner');
  const colleague = await newUser(request, 'Piet Colleague');
  const workspaceId = await workspaceIdOf(request, owner);
  await join(request, owner, workspaceId, colleague);
  return { owner, colleague, workspaceId, pageId: await createDocPage(request, owner, [paragraph('Ask ')]) };
}

const people = (page: Page) => page.getByRole('listbox', { name: 'Mention suggestions' });

/** Holds back the list of people of a workspace until the returned function is called. */
async function holdPeople(page: Page, workspaceId: string): Promise<() => void> {
  let release = (): void => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/workspaces/${workspaceId}/members`, async (route) => {
    await released;
    await route.continue();
  });
  return release;
}

async function cursorAtEnd(page: Page): Promise<void> {
  await page.locator('.ProseMirror[contenteditable="true"] p').last().click();
  await page.keyboard.press('End');
}

/** Opens the page by its address and puts the cursor at the end of its text. */
async function openAt(page: Page, pageId: string): Promise<void> {
  await page.goto(`/page/${pageId}`);
  await cursorAtEnd(page);
}

for (const saved of ['no workspace', 'the workspace of another account'] as const) {
  test(`a colleague can be mentioned in a browser that remembers ${saved}`, async ({ page, request }) => {
    const { owner, colleague, pageId } = await team(request);
    const refusals = countRefusals(page);
    await loginViaUi(page, owner);
    if (saved === 'no workspace') {
      expect(await page.evaluate((key) => localStorage.getItem(key), SAVED_WORKSPACE)).toBeNull();
    } else {
      const stranger = await workspaceIdOf(request, await newUser(request));
      await page.evaluate(([key, id]) => localStorage.setItem(key, id), [SAVED_WORKSPACE, stranger]);
    }
    await openAt(page, pageId);

    await page.keyboard.type('@Piet');
    await people(page).getByRole('option', { name: 'Piet Colleague' }).click();
    await expect(page.locator('.ProseMirror .edit2-mention-user')).toHaveText('@Piet Colleague');
    await expect.poll(async () => JSON.stringify(await savedDoc(request, owner, pageId)), { timeout: 10_000 }).toContain(colleague.userId);
    await expectAccepted(request, { user: owner, pageId, editor: page.locator('.ProseMirror'), refusals });
  });
}

/** The colleague of `team` also has a workspace of their own, with one other person and one page in it. */
async function twoWorkspaces(request: APIRequestContext) {
  const { owner, colleague, workspaceId, pageId } = await team(request);
  const res = await request.get('/api/workspaces', { headers: { Authorization: `Bearer ${colleague.accessToken}` } });
  const other = ((await res.json()) as { id: string }[]).find((w) => w.id !== workspaceId)!.id;
  await join(request, colleague, other, await newUser(request, 'Otto Elsewhere'));
  const otherPageId = await createDocPage(request, colleague, [paragraph('Elsewhere ')], other);
  return { owner, colleague, workspaceId, pageId, other, otherPageId };
}

/** Opens the page in the running app, without a reload, as the browser's Back button does. */
async function goTo(page: Page, pageId: string, text: string): Promise<void> {
  await page.evaluate((id) => {
    window.history.pushState(null, '', `/page/${id}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, pageId);
  await expect(page.locator('.ProseMirror')).toHaveText(text);
  await cursorAtEnd(page);
}

test('the people offered are never those of the page that was open before', async ({ page, request }) => {
  const { owner, colleague, workspaceId, pageId, otherPageId } = await twoWorkspaces(request);
  await loginViaUi(page, colleague);
  await openAt(page, otherPageId);
  await page.keyboard.type('@');
  await expect(people(page).getByRole('option', { name: 'Otto Elsewhere' })).toBeVisible();
  await page.keyboard.press('Escape');
  const release = await holdPeople(page, workspaceId);
  await goTo(page, pageId, 'Ask ');

  await page.keyboard.type('@');
  await expect(people(page).getByRole('option', { name: 'Today' })).toBeVisible();
  await expect(people(page).getByRole('option', { name: 'Otto Elsewhere' })).toHaveCount(0);
  release();
  await expect(people(page).getByRole('option', { name: owner.name })).toBeVisible();
  await expect(people(page).getByRole('option', { name: colleague.name })).toBeVisible();
  await expect(people(page).getByRole('option', { name: 'Otto Elsewhere' })).toHaveCount(0);
});

test('a list of people that arrives after its page was left is ignored', async ({ page, request }) => {
  const { owner, colleague, pageId, other, otherPageId } = await twoWorkspaces(request);
  await loginViaUi(page, colleague);
  const release = await holdPeople(page, other);
  const asked = page.waitForRequest(`**/api/workspaces/${other}/members`);
  await openAt(page, otherPageId);
  await asked;
  await goTo(page, pageId, 'Ask ');
  await page.keyboard.type('@');
  await expect(people(page).getByRole('option', { name: owner.name })).toBeVisible();

  const late = page.waitForResponse(`**/api/workspaces/${other}/members`);
  release();
  await (await late).finished();
  // Two frames: by then the app has handled the answer and drawn what it made of it.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(people(page).getByRole('option', { name: owner.name })).toBeVisible();
  await expect(people(page).getByRole('option', { name: 'Otto Elsewhere' })).toHaveCount(0);
});

test('a menu opened before the list of people arrived fills in by itself', async ({ page, request }) => {
  const { owner, workspaceId, pageId } = await team(request);
  await loginViaUi(page, owner);
  const release = await holdPeople(page, workspaceId);
  await openAt(page, pageId);

  await page.keyboard.type('@Piet');
  await expect(people(page)).toHaveText('No matches');
  release();
  await expect(people(page).getByRole('option', { name: 'Piet Colleague' })).toBeVisible();
});
