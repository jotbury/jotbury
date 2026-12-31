import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import {
  acceptWorkspaceInviteFromInbox,
  loginViaUi,
  newUser,
  readGuestInviteToken,
  serverHasGuests,
  uniqueTitle,
  type TestUser,
} from '../helpers.ts';

// "Move to" is offered exactly when the server accepts at least one move, lists only destinations it accepts, and each
// move made here is checked on the server. The full table of rules is in apps/api/test/move-rights.test.ts; a private
// page shared with an editor is in move-private-page.spec.ts.

test.use({ viewport: { width: 1440, height: 900 } });

const as = (u: TestUser) => ({ Authorization: `Bearer ${u.accessToken}` });

/** A workspace with an empty page list and the teamspace "Crew", its owner, and `creator`, who may write in both. */
async function world(request: APIRequestContext) {
  const send = async (u: TestUser, method: 'get' | 'post' | 'put' | 'patch' | 'delete', url: string, data?: object) => {
    const res = await request[method](`/api${url}`, { headers: as(u), ...(data ? { data } : {}) });
    expect(res.ok(), `${method} ${url}: ${await res.text()}`).toBeTruthy();
    return res.json();
  };
  const owner = await newUser(request, 'Offer Owner');
  const [{ id: ws }] = await send(owner, 'get', '/workspaces');
  for (const p of await send(owner, 'get', `/pages?workspaceId=${ws}`)) await send(owner, 'delete', `/pages/${p.id}`);
  const { id: crew } = await send(owner, 'post', `/workspaces/${ws}/teamspaces`, { name: 'Crew' });
  const join = async (role: string, crewRole?: string) => {
    const user = await newUser(request, `Offer ${role}`);
    await send(owner, 'post', '/invites', { workspaceId: ws, email: user.email, role });
    await acceptWorkspaceInviteFromInbox(request, user);
    if (crewRole) await send(owner, 'post', `/teamspaces/${crew}/members`, { userId: user.userId, role: crewRole });
    return user;
  };
  const creator = await join('editor', 'editor');
  const add = async (name: string, space: 'workspace' | 'teamspace' = 'workspace') => {
    const title = uniqueTitle(name);
    const teamspaceId = space === 'teamspace' ? crew : null;
    const { id } = await send(creator, 'post', `/workspaces/${ws}/pages`, { title, visibility: space, teamspaceId });
    return { id: id as string, title };
  };
  const addDatabase = async (name: string) => {
    const title = uniqueTitle(name);
    const { pageId } = await send(creator, 'post', `/workspaces/${ws}/databases`, { name: title });
    return { id: pageId as string, title };
  };
  const at = async (id: string) => {
    const { visibility, teamspaceId, parentId } = await send(creator, 'get', `/pages/${id}`);
    return { visibility, teamspaceId, parentId };
  };
  const lock = (id: string) => send(owner, 'patch', `/pages/${id}`, { locked: true });
  return { owner, creator, crew, send, join, add, addDatabase, at, lock };
}

const row = (page: Page, title: string) => page.locator('.sidebar .page-row').filter({ hasText: title });

/** Opens the page's sidebar menu, then its own "⋯" menu, and checks whether each has the item. The "⋯" menu stays open. */
async function expectOffered(page: Page, title: string, offered: boolean): Promise<void> {
  await row(page, title).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Add to favourites' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Move to…' })).toHaveCount(offered ? 1 : 0);
  await page.keyboard.press('Escape');
  await row(page, title).locator('.page-name').click();
  await expect(page.locator('.page-row.active')).toContainText(title);
  await page.getByRole('button', { name: 'Page options' }).click();
  await expect(page.getByRole('menuitem', { name: /^(Page history|Copy link)$/ }).first()).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Move to', exact: true })).toHaveCount(offered ? 1 : 0);
}

/** From the open "⋯" menu: the dialog lists exactly `options`; moves the page to `choice`. */
async function moveFromMenu(page: Page, title: string, options: string[], choice: string): Promise<void> {
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Move “${title}”` });
  const select = dialog.getByLabel('Destination');
  await expect(select).toBeVisible();
  const listed = (await select.locator('option:not([hidden])').allTextContents()).map((t) => t.trim());
  expect(listed).toEqual(options);
  await select.selectOption({ label: choice });
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

const WORKSPACE = 'Workspace (all members)';
const PRIVATE = 'Private (only you)';
const CREW = 'Teamspace: Crew';
const PARENT = 'the other page';

type Case = { who: string; join: [role: string, crewRole?: string] | null; options: string[]; choice?: string };

const CASES: Record<'workspace' | 'teamspace', Case[]> = {
  workspace: [
    { who: 'its creator', join: null, options: [WORKSPACE, PRIVATE, CREW, PARENT], choice: PRIVATE },
    { who: 'an admin who is in no teamspace', join: ['admin'], options: [WORKSPACE, PARENT], choice: PARENT },
    { who: 'another editor', join: ['editor', 'editor'], options: [PARENT], choice: PARENT },
    { who: 'a commenter', join: ['commenter'], options: [] },
    { who: 'a viewer', join: ['viewer'], options: [] },
  ],
  teamspace: [
    { who: 'its creator', join: null, options: [WORKSPACE, PRIVATE, CREW, PARENT], choice: WORKSPACE },
    { who: 'an admin who only views the teamspace', join: ['admin', 'viewer'], options: [WORKSPACE, CREW, PARENT], choice: WORKSPACE },
    { who: 'an owner of the teamspace', join: ['editor', 'owner'], options: [WORKSPACE, CREW, PARENT], choice: WORKSPACE },
    { who: 'another editor of the teamspace', join: ['editor', 'editor'], options: [PARENT], choice: PARENT },
    { who: 'a viewer of the teamspace', join: ['editor', 'viewer'], options: [] },
  ],
};

for (const [space, cases] of Object.entries(CASES) as Array<['workspace' | 'teamspace', Case[]]>) {
  for (const c of cases) {
    test(`a ${space} page, ${c.who}: ${c.choice ? 'the listed moves are the accepted ones, and one is made' : 'no "Move to"'}`, async ({ page, request }) => {
      const w = await world(request);
      const moved = await w.add('Plan', space);
      const parent = await w.add('Shelf', space);
      await loginViaUi(page, c.join ? await w.join(...c.join) : w.creator);
      await expectOffered(page, moved.title, c.choice !== undefined);
      const before = await w.at(moved.id);
      if (!c.choice) {
        // Nothing to drag either: every drop would be refused.
        await expect(row(page, moved.title)).toHaveAttribute('draggable', 'false');
        return;
      }
      const named = (o: string) => (o === PARENT ? parent.title : o);
      await moveFromMenu(page, moved.title, c.options.map(named), named(c.choice));
      expect(await w.at(moved.id)).toEqual(
        c.choice === PARENT
          ? { ...before, parentId: parent.id }
          : { visibility: c.choice === PRIVATE ? 'private' : 'workspace', teamspaceId: null, parentId: null },
      );
    });
  }
}

for (const kind of ['page', 'database'] as const) {
  test(`another editor and a ${kind} with no other page to put it under: no "Move to" until there is one`, async ({ page, request }) => {
    const w = await world(request);
    const moved = kind === 'page' ? await w.add('Alone') : await w.addDatabase('Alone');
    await loginViaUi(page, await w.join('editor'));
    await expectOffered(page, moved.title, false);

    const parent = await w.add('Shelf');
    await page.reload();
    await expectOffered(page, moved.title, true);
    // Nothing is preselected, so a stray Enter or click cannot nest the page: the browser asks for a choice instead.
    await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const select = dialog.getByLabel('Destination');
    await expect(select).toHaveValue('');
    const moves: string[] = [];
    page.on('request', (r) => r.method() === 'PATCH' && moves.push(r.url()));
    await dialog.getByRole('button', { name: 'Move', exact: true }).click();
    await expect(select).toBeFocused();
    expect(await select.evaluate((el: HTMLSelectElement) => el.validationMessage)).not.toBe('');
    expect(moves).toEqual([]);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Page options' }).click();
    await moveFromMenu(page, moved.title, [parent.title], parent.title);
    expect((await w.at(moved.id)).parentId).toBe(parent.id);
  });
}

test('a locked page: its creator is not offered "Move to" and cannot drag it, the workspace owner can move it', async ({ page, request, browser }) => {
  const w = await world(request);
  const locked = await w.add('Frozen');
  const parent = await w.add('Shelf');
  await w.lock(locked.id);
  await loginViaUi(page, w.creator);
  await expectOffered(page, locked.title, false);
  await expect(row(page, locked.title)).toHaveAttribute('draggable', 'false');
  await expect(row(page, parent.title)).toHaveAttribute('draggable', 'true');

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const ownerView = await context.newPage();
  await loginViaUi(ownerView, w.owner);
  await expectOffered(ownerView, locked.title, true);
  await moveFromMenu(ownerView, locked.title, [WORKSPACE, CREW, parent.title], parent.title);
  expect((await w.at(locked.id)).parentId).toBe(parent.id);
  await context.close();
});

test('dragging: another editor nests the page where the server allows it; a refused drop says so and moves nothing', async ({ page, request }) => {
  const w = await world(request);
  const moved = await w.add('Plan');
  const locked = await w.add('Frozen');
  const parent = await w.add('Shelf');
  await w.lock(locked.id);
  await loginViaUi(page, await w.join('editor'));
  const alerts: string[] = [];
  page.on('dialog', (d) => {
    alerts.push(d.message());
    void d.accept();
  });
  const drop = async (target: Locator) => {
    const answered = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/pages/${moved.id}`));
    await row(page, moved.title).dragTo(target);
    return (await answered).status();
  };
  expect(await drop(row(page, locked.title))).toBe(403);
  await expect.poll(() => alerts).toEqual(['Could not move that page.']);
  expect((await w.at(moved.id)).parentId).toBeNull();
  expect(await drop(row(page, parent.title))).toBe(200);
  expect((await w.at(moved.id)).parentId).toBe(parent.id);
  expect(alerts).toHaveLength(1);
});

test('rights lost while the menu or the dialog is open: a plain sentence, and the page stays where it is', async ({ page, request }) => {
  const w = await world(request);
  const moved = await w.add('Plan');
  await loginViaUi(page, w.creator);
  await expectOffered(page, moved.title, true);
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Destination').selectOption({ label: PRIVATE });
  await w.lock(moved.id);
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Could not move page.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // The sidebar still shows the page as it was before the lock.
  await page.getByRole('button', { name: 'Page options' }).click();
  const alert = page.waitForEvent('dialog');
  await page.getByRole('menuitem', { name: 'Move to', exact: true }).click();
  const shown = await alert;
  expect(shown.message()).toBe('Could not move that page.');
  await shown.accept();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await w.at(moved.id)).visibility).toBe('workspace');
});

test('a guest who may edit a shared page has no "Move to", and the server gives a guest no destinations', async ({ page, request }) => {
  const w = await world(request);
  const shared = await w.add('Shared');
  const guest = await newUser(request, 'Offer Guest');
  if (await serverHasGuests(request, w.owner)) {
    await w.send(w.owner, 'post', `/pages/${shared.id}/guests`, { email: guest.email, role: 'editor' });
    const token = readGuestInviteToken({ email: guest.email, pageId: shared.id });
    await w.send(guest, 'post', '/guest-invites/accept', { token });
    await loginViaUi(page, guest);
    await page.getByLabel('Shared with me').getByText(shared.title).click();
    await expect(page.getByRole('main').getByText(shared.title).first()).toBeVisible();
  } else {
    // Guests off: the page is closed to an account that is not a member.
    await loginViaUi(page, guest);
    await expect(page.getByText(shared.title)).toHaveCount(0);
  }
  await expect(page.getByRole('menuitem', { name: /^Move to/ })).toHaveCount(0);
  const targets = await request.get(`/api/pages/${shared.id}/move-targets`, { headers: as(guest) });
  expect(targets.status()).toBe(404);
});
