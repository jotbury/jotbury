import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page } from '@playwright/test';
import { chooseWorkspaceMenuItem, loginViaUi, newUser, readGuestInviteToken, serverHasGuests, uniqueTitle, type TestUser } from '../helpers.ts';

// Gap 9 (2026-12-18): an invite to an address that already has an account appears in that account's Inbox with
// Accept and Decline, and the emailed link never asks an existing account to choose a password.
// Screenshots go to E2E_SHOTS_DIR when it is set (review evidence only; nothing is asserted on them).

const SHOTS = process.env.E2E_SHOTS_DIR;

async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

function authz(u: TestUser) {
  return { Authorization: `Bearer ${u.accessToken}` };
}

async function workspaceOf(request: APIRequestContext, u: TestUser): Promise<{ id: string; name: string }> {
  const res = await request.get('/api/workspaces', { headers: authz(u) });
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as Array<{ id: string; name: string }>)[0];
}

/** Invite an EXISTING account. The inviter never gets the link (review of gap 9), so the test reads the
 * emailed link's token from the server's database, as it does for guest links. */
async function inviteExisting(request: APIRequestContext, owner: TestUser, invitee: TestUser, role = 'commenter') {
  const ws = await workspaceOf(request, owner);
  const res = await request.post(`/api/workspaces/${ws.id}/invites`, {
    headers: authz(owner),
    data: { email: invitee.email, role },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  const body = (await res.json()) as { token?: string; invitePath: string | null; linkWithheld: boolean };
  expect(body.linkWithheld).toBe(true);
  expect(body.token).toBeUndefined();
  expect(body.invitePath).toBeNull();
  return { ws, token: readGuestInviteToken({ email: invitee.email, kind: 'workspace' }) };
}

async function isMember(request: APIRequestContext, u: TestUser, workspaceId: string): Promise<boolean> {
  const res = await request.get('/api/workspaces', { headers: authz(u) });
  return ((await res.json()) as Array<{ id: string }>).some((w) => w.id === workspaceId);
}

function inbox(page: Page) {
  return page.getByRole('button', { name: /^Notifications/ });
}

test('accept a workspace invite from the Inbox notification', async ({ page, request }) => {
  const owner = await newUser(request, 'Inviting Owner');
  const invitee = await newUser(request, 'Invited Person');
  const { ws } = await inviteExisting(request, owner, invitee, 'commenter');

  await loginViaUi(page, invitee);
  await expect(inbox(page)).toHaveAccessibleName('Notifications (1 unread)');
  await inbox(page).click();
  const item = page.getByRole('group', { name: 'Invite' });
  await expect(item).toContainText('Inviting Owner invited you to');
  await expect(item).toContainText(ws.name);
  await expect(item).toContainText('as commenter');
  await shot(page, 'notification-accept-decline');

  await item.getByRole('button', { name: 'Accept' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
  await expect.poll(() => isMember(request, invitee, ws.id)).toBe(true);
  await expect(inbox(page)).toHaveAccessibleName('Notifications');
});

test('decline from the Inbox: the invite is gone and the inviter sees it as Declined in Members', async ({ page, browser, request }) => {
  const owner = await newUser(request, 'Declined Owner');
  const invitee = await newUser(request, 'Declining Person');
  const { ws, token } = await inviteExisting(request, owner, invitee);

  await loginViaUi(page, invitee);
  await inbox(page).click();
  const item = page.getByRole('group', { name: 'Invite' });
  await item.getByRole('button', { name: 'Decline' }).click();
  await expect(item).toHaveCount(0);
  await expect(page.getByText('No notifications yet.')).toBeVisible();
  expect(await isMember(request, invitee, ws.id)).toBe(false);
  // The link is dead too.
  const preview = await request.get(`/api/invites/${token}/preview`);
  expect(preview.status()).toBe(404);

  const ownerContext = await browser.newContext();
  const ownerPage = await ownerContext.newPage();
  try {
    await loginViaUi(ownerPage, owner);
    await chooseWorkspaceMenuItem(ownerPage, 'Members');
    const dialog = ownerPage.getByRole('dialog', { name: 'Members' });
    const row = dialog.locator('tr', { hasText: invitee.email });
    await expect(row).toContainText('Declined');
    await expect(row.getByRole('button', { name: 'Resend' })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Revoke' })).toBeVisible();
    await shot(ownerPage, 'members-declined');
  } finally {
    await ownerContext.close();
  }
});

test('the email link while signed in as the invited account accepts in one click (no password form)', async ({ page, request }) => {
  const owner = await newUser(request, 'Link Owner');
  const invitee = await newUser(request, 'Link Person');
  const { ws, token } = await inviteExisting(request, owner, invitee, 'editor');

  await loginViaUi(page, invitee);
  await page.goto(`/invite/${token}?signin=1`);
  await expect(page.getByRole('heading', { name: `Join ${ws.name}` })).toBeVisible();
  await expect(page.getByText('Choose a password')).toHaveCount(0);
  await expect(page.getByLabel('Password')).toHaveCount(0);
  await shot(page, 'link-signed-in-one-click');
  await page.getByRole('button', { name: 'Accept invite' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
  await expect.poll(() => isMember(request, invitee, ws.id)).toBe(true);
});

test('the mailed link signed out goes straight to "Sign in to join" and joins after sign-in', async ({ page, request }) => {
  const owner = await newUser(request, 'Hint Owner');
  const invitee = await newUser(request, 'Hint Person');
  const { ws, token } = await inviteExisting(request, owner, invitee);

  await page.goto(`/invite/${token}?signin=1`);
  await expect(page.getByRole('heading', { name: `Sign in to join ${ws.name}` })).toBeVisible();
  await expect(page.getByText('Choose a password')).toHaveCount(0);
  await shot(page, 'link-signed-out-hint');
  await page.getByLabel('Email').fill(invitee.email);
  await page.getByLabel('Password').fill(invitee.password);
  await page.getByRole('button', { name: 'Sign in and join' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
  await expect.poll(() => isMember(request, invitee, ws.id)).toBe(true);
});

test('the link signed in as a different account says so and offers to sign out and switch', async ({ page, request }) => {
  const owner = await newUser(request, 'Switch Owner');
  const invitee = await newUser(request, 'Switch Person');
  const other = await newUser(request, 'Someone Else');
  const { ws, token } = await inviteExisting(request, owner, invitee);

  await loginViaUi(page, other);
  await page.goto(`/invite/${token}?signin=1`);
  await expect(page.getByRole('heading', { name: 'This invite is for another account' })).toBeVisible();
  await expect(page.getByText(invitee.email)).toHaveCount(0);
  await shot(page, 'link-different-account');
  await page.getByRole('button', { name: 'Sign out and switch' }).click();
  await expect(page.getByRole('heading', { name: `Sign in to join ${ws.name}` })).toBeVisible();
  await page.getByLabel('Email').fill(invitee.email);
  await page.getByLabel('Password').fill(invitee.password);
  await page.getByRole('button', { name: 'Sign in and join' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
  await expect.poll(() => isMember(request, invitee, ws.id)).toBe(true);
  expect(await isMember(request, other, ws.id)).toBe(false);
});

test('a guest page invite to an existing account: Inbox accept opens the page, and the link accepts in one click', async ({ page, request }) => {
  const owner = await newUser(request, 'Guest Owner');
  const guest = await newUser(request, 'Guest Person');
  const ws = await workspaceOf(request, owner);
  const guests = await serverHasGuests(request, owner);
  const mkPage = async (title: string) => {
    const res = await request.post('/api/pages', { headers: authz(owner), data: { workspaceId: ws.id, title } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  };
  const titleA = uniqueTitle('Shared A');
  const titleB = uniqueTitle('Shared B');
  const pageA = await mkPage(titleA);
  const pageB = await mkPage(titleB);
  const share = (pageId: string) =>
    request.post(`/api/pages/${pageId}/guests`, { headers: authz(owner), data: { email: guest.email, role: 'commenter' } });

  if (!guests) {
    // Guests off: there is no guest invite, so nothing reaches the Inbox.
    expect((await share(pageA)).status()).toBe(404);
    const n = await request.get('/api/notifications', { headers: authz(guest) });
    expect(((await n.json()) as { invites: unknown[] }).invites).toEqual([]);
    return;
  }
  expect((await share(pageA)).ok()).toBeTruthy();
  expect((await share(pageB)).ok()).toBeTruthy();

  await loginViaUi(page, guest);
  await inbox(page).click();
  const item = page.getByRole('group', { name: 'Invite' }).filter({ hasText: titleA });
  await expect(item).toContainText('Guest Owner shared a page with you:');
  await shot(page, 'notification-guest');
  await item.getByRole('button', { name: 'Accept' }).click();
  await expect(page).toHaveURL(new RegExp(`page=${pageA}`));

  // The emailed link (its token read from the server's database: guest links are only mailed), while signed in.
  const token = readGuestInviteToken({ email: guest.email, pageId: pageB });
  await page.goto(`/invite/${token}?signin=1`);
  await expect(page.getByRole('heading', { name: 'A page was shared with you' })).toBeVisible();
  await expect(page.getByText('Choose a password')).toHaveCount(0);
  await page.getByRole('button', { name: 'Accept invite' }).click();
  await expect(page).toHaveURL(new RegExp(`page=${pageB}`));
});
