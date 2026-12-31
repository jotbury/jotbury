import { expect, test } from './fixtures.ts';
import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { acceptWorkspaceInviteFromInbox, chooseWorkspaceMenuItem, loginViaUi, newUser, readGuestInviteToken, serverHasGuests, uniqueTitle, type TestUser } from '../helpers.ts';
import { guestOnlyUser, loginGuest } from './live-page.ts';

// Guests web fixes from the fourth 2026-11-28 review round (the guests design). Each test failed before its fix.
// Every test learns the mode from the server under test (serverHasGuests: /auth/me and a guest route must agree) and never
// skips: with guests on it checks the guest behaviour; with guests off (JOTBURY_GUESTS unset) it checks that the same
// scenario is closed off (guest routes 404, no guest UI, no access to another workspace's page).

function authz(user: TestUser) {
  return { Authorization: `Bearer ${user.accessToken}` };
}

async function workspaceId(request: APIRequestContext, user: TestUser): Promise<string> {
  const res = await request.get('/api/workspaces', { headers: authz(user) });
  return ((await res.json()) as Array<{ id: string }>)[0].id;
}

async function apiPage(request: APIRequestContext, user: TestUser, title: string): Promise<string> {
  const res = await request.post('/api/pages', { headers: authz(user), data: { workspaceId: await workspaceId(request, user), title } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

/**
 * Guests off: every guest route answers 404 with the guest routes' own `{ error: 'not found' }` body and does nothing
 * (apps/api/src/routes/guests.ts checks the flag before reading the request). This does not claim the route is
 * indistinguishable from an unregistered one, which answers the app's generic 404 body instead.
 */
async function expectGuestRoutesClosed(request: APIRequestContext, owner: TestUser, pageId: string): Promise<void> {
  const closed = async (what: string, res: APIResponse) => {
    expect(res.status(), `${what} with guests off`).toBe(404);
    expect(await res.json(), `${what} body with guests off`).toEqual({ error: 'not found' });
  };
  const invite = await request.post(`/api/pages/${pageId}/guests`, {
    headers: authz(owner),
    data: { email: `outsider-${Date.now()}@example.com`, role: 'viewer' },
  });
  await closed('POST /pages/:id/guests', invite);
  const ws = await workspaceId(request, owner);
  await closed('GET /workspaces/:id/guests', await request.get(`/api/workspaces/${ws}/guests`, { headers: authz(owner) }));
  await closed('GET /me/shared-pages', await request.get('/api/me/shared-pages', { headers: authz(owner) }));
  const accept = await request.post('/api/guest-invites/accept', { headers: authz(owner), data: { token: 'not-a-real-token' } });
  await closed('POST /guest-invites/accept', accept);
}

/** Every address gets the same guest invite (no account oracle); an existing account then accepts it signed in. */
async function shareAsGuest(request: APIRequestContext, owner: TestUser, pageId: string, guest: TestUser, role: string) {
  const res = await request.post(`/api/pages/${pageId}/guests`, { headers: authz(owner), data: { email: guest.email, role } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const token = readGuestInviteToken({ email: guest.email, pageId });
  const acc = await request.post('/api/guest-invites/accept', { headers: authz(guest), data: { token } });
  expect(acc.ok(), await acc.text()).toBeTruthy();
}

test('the share box never carries a role picked for a member over to a new guest target', async ({ page, request }) => {
  const owner = await newUser(request, 'Carry Owner');
  const bob = await newUser(request, 'Bob Member');
  const guests = await serverHasGuests(request, owner);
  const ws = await workspaceId(request, owner);
  const inv = await request.post('/api/invites', { headers: authz(owner), data: { workspaceId: ws, email: bob.email, role: 'viewer' } });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, bob);

  await loginViaUi(page, owner);
  const title = uniqueTitle('Carry');
  await apiPage(request, owner, title);
  await page.reload();
  await page.locator('.sidebar .page-name', { hasText: title }).click();
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share page' });
  const box = dialog.getByRole('textbox', { name: guests ? 'Add people by name or email' : 'Add a member by name or email' });
  const role = dialog.getByLabel('Permission for the invite');
  const inviteBtn = dialog.getByRole('button', { name: 'Invite', exact: true });

  await box.fill(bob.email);
  await expect(inviteBtn).toBeEnabled();
  await role.selectOption('editor');
  await box.fill('');
  const outsider = `outsider-${Date.now()}@example.com`;
  await box.fill(outsider);
  if (!guests) {
    // Guests off: a non-member address is never a guest target; the card says to invite them from Members first.
    await expect(dialog.getByText(`${outsider} is not in this workspace. Invite them from Members first.`)).toBeVisible();
    await expect(dialog.getByText('Guest', { exact: true })).toHaveCount(0);
    await expect(inviteBtn).toBeDisabled();
    return;
  }
  await expect(dialog.getByText('Guest', { exact: true })).toBeVisible();
  await expect(role).toHaveValue('');
  await expect(inviteBtn).toBeDisabled();
  await expect(dialog.getByText('Choose a role for this guest.')).toBeVisible();
});

test('removing a guest in Members asks to confirm first, like removing a member', async ({ page, request }) => {
  const owner = await newUser(request, 'Roster Owner');
  const guest = await newUser(request, 'Gwen Guest');
  const pageId = await apiPage(request, owner, uniqueTitle('Roster'));
  const guests = await serverHasGuests(request, owner);
  if (guests) await shareAsGuest(request, owner, pageId, guest, 'viewer');
  else await expectGuestRoutesClosed(request, owner, pageId);

  await loginViaUi(page, owner);
  await page.locator('button', { has: page.locator('.ws-switcher-name') }).click();
  await page.getByRole('menuitem', { name: 'Members', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Members' });
  if (!guests) {
    // Guests off: Members lists the owner and no Guests section at all (the roster route 404s).
    await expect(dialog.locator('tr', { hasText: owner.email })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: /^Guests/ })).toHaveCount(0);
    await expect(dialog.locator('tr', { hasText: guest.email })).toHaveCount(0);
    return;
  }
  await expect(dialog.getByRole('heading', { name: 'Guests (1)' })).toBeVisible();
  const row = dialog.locator('tr', { hasText: guest.email });
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Remove', exact: true })).toBeVisible();

  await row.getByRole('button', { name: 'Remove', exact: true }).click();
  await row.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(dialog.locator('tr', { hasText: guest.email })).toHaveCount(0);
});

test('a guest sees no Ask AI, Image or Page starter chips; a viewer guest sees none at all', async ({ page, request }) => {
  const owner = await newUser(request, 'Chips Owner');
  const viewTitle = uniqueTitle('A chips view');
  const editTitle = uniqueTitle('B chips edit');
  const viewId = await apiPage(request, owner, viewTitle);
  const editId = await apiPage(request, owner, editTitle);
  if (!(await serverHasGuests(request, owner))) {
    // Guests off: no guest can be invited, and another account cannot open the page at all.
    await expectGuestRoutesClosed(request, owner, viewId);
    const outsider = await newUser(request, 'Chip Outsider');
    const ownTitle = uniqueTitle('Own page of outsider');
    await apiPage(request, outsider, ownTitle);
    expect((await request.get(`/api/pages/${viewId}`, { headers: authz(outsider) })).status()).toBe(404);
    await loginViaUi(page, outsider);
    // The sidebar has loaded (the outsider's own page shows) before checking what it must not show.
    await expect(page.locator('.sidebar .page-name', { hasText: ownTitle })).toBeVisible();
    await expect(page.getByLabel('Shared with me')).toHaveCount(0);
    await expect(page.getByText(viewTitle)).toHaveCount(0);
    return;
  }
  const guest = await guestOnlyUser(request, owner, viewId, 'viewer', 'Chip Guest');
  await shareAsGuest(request, owner, editId, guest, 'editor');

  await page.goto(`/?page=${viewId}`);
  await loginGuest(page, guest);
  await expect(page.getByLabel('Page title')).toHaveValue(viewTitle);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.getByLabel('Starter blocks')).toHaveCount(0);

  await page.getByRole('listitem').filter({ hasText: editTitle }).click();
  await expect(page.getByLabel('Page title')).toHaveValue(editTitle);
  const chips = page.getByLabel('Starter blocks');
  await expect(chips).toBeVisible();
  await expect(chips.getByRole('button', { name: 'To-do list' })).toBeVisible();
  await expect(chips.getByRole('button', { name: 'Table' })).toBeVisible();
  await expect(chips.getByRole('button', { name: 'Ask AI' })).toHaveCount(0);
  await expect(chips.getByRole('button', { name: 'Image' })).toHaveCount(0);
  await expect(chips.getByRole('button', { name: 'Page' })).toHaveCount(0);
  // review pass 1 (LOW): no Ask AI in the selection toolbar either (the server refuses AI and uploads for guests).
  // The editor is frozen (contenteditable=false) until the live-editing connection is up, and keystrokes sent while it is
  // frozen are dropped; so wait for it to be editable, type, and wait for the text to land before selecting all.
  const editor = page.locator('.ProseMirror');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await editor.click();
  await page.keyboard.type('guest words');
  await expect(editor).toContainText('guest words');
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+a`);
  const toolbar = page.getByRole('toolbar', { name: 'Text formatting' });
  await expect(toolbar.getByRole('button', { name: 'Bold' })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: 'Image' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Ask AI' })).toHaveCount(0);
});

test('after one guest signs out, the next guest in the tab lands on their own page, never the previous one', async ({ page, request }) => {
  const owner = await newUser(request, 'Switch Owner');
  const aTitle = uniqueTitle('Page of A');
  const bTitle = uniqueTitle('Page of B');
  if (!(await serverHasGuests(request, owner))) {
    // Guests off: there are no guest accounts; two people signing in one after the other in the same tab each land
    // in their own workspace and never see the previous person's pages or a Shared with me list.
    const aId = await apiPage(request, owner, aTitle);
    await expectGuestRoutesClosed(request, owner, aId);
    const first = await newUser(request, 'First Person');
    const second = await newUser(request, 'Second Person');
    const firstTitle = uniqueTitle('Own page of first');
    const secondTitle = uniqueTitle('Own page of second');
    await apiPage(request, first, firstTitle);
    await apiPage(request, second, secondTitle);
    await loginViaUi(page, first);
    await expect(page.locator('.sidebar .page-name', { hasText: firstTitle })).toBeVisible();
    await chooseWorkspaceMenuItem(page, 'Log out');
    await loginViaUi(page, second);
    // The second person's sidebar has loaded (their own page shows) before checking what it must not show.
    await expect(page.locator('.sidebar .page-name', { hasText: secondTitle })).toBeVisible();
    await expect(page.getByText(firstTitle)).toHaveCount(0);
    await expect(page.getByText(aTitle)).toHaveCount(0);
    await expect(page.getByLabel('Shared with me')).toHaveCount(0);
    return;
  }
  const a = await guestOnlyUser(request, owner, await apiPage(request, owner, aTitle), 'viewer', 'Guest A');
  const b = await guestOnlyUser(request, owner, await apiPage(request, owner, bTitle), 'viewer', 'Guest B');

  await page.goto('/');
  await loginGuest(page, a);
  await expect(page.getByLabel('Page title')).toHaveValue(aTitle);
  await page.getByRole('button', { name: 'Sign out' }).click();

  await loginGuest(page, b);
  await expect(page.getByLabel('Page title')).toHaveValue(bTitle);
  await expect(page.getByText('This page is no longer shared with you.')).toHaveCount(0);
  await expect(page.getByLabel('Shared with me')).not.toContainText(aTitle);
});

test('signing in to accept a guest invite opens the accepted page, not the first shared page', async ({ page, request }) => {
  const user = await newUser(request, 'Accepting Guest');
  const acceptedPageId = 'page-accepted-by-invite';
  // The invite endpoints are stubbed: this checks where the accept form sends the browser with the returned page id.
  await page.route('**/api/invites/*/preview', (route) =>
    route.fulfill({
      json: { kind: 'guest', workspaceName: 'Stub workspace', role: 'viewer', maskedEmail: 'a***@example.com', name: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
    }),
  );
  await page.route('**/api/auth/accept-invite', (route) => route.fulfill({ status: 409, json: { error: 'that email already has an account' } }));
  await page.route('**/api/guest-invites/accept', (route) => route.fulfill({ json: { pageId: acceptedPageId } }));

  await page.goto('/invite/stub-token');
  await page.getByPlaceholder('Full name').fill('Accepting Guest');
  await page.getByPlaceholder('At least 8 characters').fill('Str0ng-pass-word!9');
  await page.locator('form button[type="submit"]').click();
  await page.getByPlaceholder('Email address').fill(user.email);
  await page.getByPlaceholder('Password').fill(user.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => url.searchParams.get('page') === acceptedPageId);
});

// review pass 1 (MEDIUM + LOW): a member of workspace A who is a guest of workspace B (section 1) gets the Shared
// with me list in their normal sidebar, opens B's page in the guest view (no Ask AI there), and can go back.
test('a member who is also a guest elsewhere reaches the shared page from the sidebar and the share link; no Ask AI', async ({ page, request }) => {
  const ownerB = await newUser(request, 'Other Workspace Owner');
  const member = await newUser(request, 'Member Of A');
  const title = uniqueTitle('B shared page');
  const pageId = await apiPage(request, ownerB, title);
  if (!(await serverHasGuests(request, ownerB))) {
    // Guests off: the page cannot be shared outside workspace B; the member sees no Shared with me list, the API
    // answers 404, and the share link opens their own workspace, never B's page.
    await expectGuestRoutesClosed(request, ownerB, pageId);
    const ownTitle = uniqueTitle('Own page of member');
    await apiPage(request, member, ownTitle);
    expect((await request.get(`/api/pages/${pageId}`, { headers: authz(member) })).status()).toBe(404);
    await loginViaUi(page, member);
    await expect(page.locator('.sidebar .page-name', { hasText: ownTitle })).toBeVisible();
    await expect(page.getByLabel('Shared with me')).toHaveCount(0);
    await page.goto(`/?page=${pageId}`);
    await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
    // The member's own sidebar has loaded again before checking that B's page is nowhere.
    await expect(page.locator('.sidebar .page-name', { hasText: ownTitle })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back to workspace' })).toHaveCount(0);
    await expect(page.getByText(title)).toHaveCount(0);
    return;
  }
  await shareAsGuest(request, ownerB, pageId, member, 'editor');

  await loginViaUi(page, member);
  const shared = page.getByLabel('Shared with me');
  await expect(shared).toBeVisible();
  await shared.getByRole('listitem').filter({ hasText: title }).click();
  await expect(page.getByLabel('Page title')).toHaveValue(title);
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask AI' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Back to workspace' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();

  // The share mail's ?page= link opens the same guest view straight away.
  await page.goto(`/?page=${pageId}`);
  await expect(page.getByLabel('Page title')).toHaveValue(title);
  await expect(page.getByRole('button', { name: 'Back to workspace' })).toBeVisible();
});

test('a member with nothing shared sees no Shared with me list and keeps Ask AI in their own editor', async ({ page, request }) => {
  const member = await newUser(request, 'Plain Member');
  const title = uniqueTitle('Own page');
  await apiPage(request, member, title);
  await loginViaUi(page, member);
  await page.locator('.sidebar .page-name', { hasText: title }).click();
  await expect(page.getByRole('button', { name: 'Ask AI' }).first()).toBeVisible();
  await expect(page.getByLabel('Shared with me')).toHaveCount(0);
});
