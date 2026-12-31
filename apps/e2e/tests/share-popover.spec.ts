import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page } from '@playwright/test';
import { acceptWorkspaceInviteFromInbox, createPageViaUi, loginViaUi, newUser, serverHasGuests, uniqueTitle, type TestUser } from '../helpers.ts';

// Production bug (2026-11-28): in the Share card, typing an email left no role choice and no Invite button, because
// both rendered only after a suggestion was clicked. The role picker and Invite are now always shown, a typed member
// email counts as picking that member, and a non-member email gets a clear answer (guest invite when JOTBURY_GUESTS is
// on, a message when it is off). The mode-specific tests learn the mode from the server under test (serverHasGuests:
// /auth/me and a guest route must agree) and check the behaviour of that mode; none is ever skipped.

async function workspaceId(request: APIRequestContext, user: TestUser): Promise<string> {
  const res = await request.get('/api/workspaces', { headers: { Authorization: `Bearer ${user.accessToken}` } });
  const list = (await res.json()) as Array<{ id: string }>;
  return list[0].id;
}

/** Adds `member` to `owner`'s workspace through the real invite + accept API. */
async function addMember(request: APIRequestContext, owner: TestUser, member: TestUser): Promise<void> {
  const ws = await workspaceId(request, owner);
  const inv = await request.post('/api/invites', {
    headers: { Authorization: `Bearer ${owner.accessToken}` },
    data: { workspaceId: ws, email: member.email, role: 'viewer' },
  });
  expect(inv.ok(), await inv.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, member);
}

async function openShare(page: Page) {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share page' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('typing a member’s full email shows the permission and Invite, and shares with the chosen role', async ({ page, request }) => {
  const owner = await newUser(request, 'Share Owner');
  const member = await newUser(request, 'Mia Member');
  await addMember(request, owner, member);

  await loginViaUi(page, owner);
  await createPageViaUi(page, uniqueTitle('Share card'));
  const dialog = await openShare(page);

  const box = dialog.getByRole('textbox', { name: /Add (a member|people) by name or email/ });
  const role = dialog.getByLabel('Permission for the invite');
  const inviteBtn = dialog.getByRole('button', { name: 'Invite', exact: true });

  // Before anything is typed the permission is already shown, and Invite says why it is disabled.
  await expect(role).toBeVisible();
  await expect(role).toHaveValue('viewer');
  await expect(inviteBtn).toBeDisabled();
  await expect(dialog.getByText('Pick a person or enter an email.')).toBeVisible();

  // Not an email yet.
  await box.fill('mia');
  await expect(dialog.getByText('Enter a valid email or pick a person.')).toBeVisible();
  await expect(inviteBtn).toBeDisabled();

  // The member's full email, typed in another case, without clicking the suggestion.
  await box.fill(`  ${member.email.toUpperCase()} `);
  await expect(inviteBtn).toBeEnabled();
  await role.selectOption('editor');
  await inviteBtn.click();

  const row = dialog.locator('.sp-row', { hasText: member.email });
  await expect(row).toBeVisible();
  await expect(row.getByLabel(`Role for ${member.name}`)).toHaveValue('editor');
  await expect(box).toHaveValue('');
  await expect(box).toBeFocused();
});

test('typing a member’s email and pressing Enter shares with the default Can view', async ({ page, request }) => {
  const owner = await newUser(request, 'Share Owner');
  const member = await newUser(request, 'Eli Enter');
  await addMember(request, owner, member);

  await loginViaUi(page, owner);
  await createPageViaUi(page, uniqueTitle('Share enter'));
  const dialog = await openShare(page);

  const box = dialog.getByRole('textbox', { name: /Add (a member|people) by name or email/ });
  await box.fill(member.email);
  await box.press('Enter');

  const row = dialog.locator('.sp-row', { hasText: member.email });
  await expect(row).toBeVisible();
  await expect(row.getByLabel(`Role for ${member.name}`)).toHaveValue('viewer');
});

test('a non-member email: guests off says to invite them from Members; guests on needs a chosen role, then shares as a guest', async ({ page, request }) => {
  const owner = await newUser(request, 'Share Owner');
  const guest = await newUser(request, 'Gus Guest');
  const guests = await serverHasGuests(request, owner);

  await loginViaUi(page, owner);
  await createPageViaUi(page, uniqueTitle('Share outsider'));
  const dialog = await openShare(page);

  const box = dialog.getByRole('textbox', { name: guests ? 'Add people by name or email' : 'Add a member by name or email' });
  const role = dialog.getByLabel('Permission for the invite');
  const inviteBtn = dialog.getByRole('button', { name: 'Invite', exact: true });

  await box.fill(guest.email);
  if (!guests) {
    await expect(dialog.getByText(`${guest.email} is not in this workspace. Invite them from Members first.`)).toBeVisible();
    await expect(dialog.getByText('Guest', { exact: true })).toHaveCount(0);
    await expect(inviteBtn).toBeDisabled();
    await expect(role).toBeVisible();
    return;
  }
  await expect(dialog.getByText('Guest', { exact: true })).toBeVisible();
  await expect(role).toHaveValue('');
  await expect(inviteBtn).toBeDisabled();
  await expect(dialog.getByText('Choose a role for this guest.')).toBeVisible();

  await role.selectOption('commenter');
  await expect(inviteBtn).toBeEnabled();
  await inviteBtn.click();

  // An existing account gets the same invite as a new address (pen test guests-run-1): a notice, and no guest row until
  // the account itself accepts.
  await expect(dialog.getByText(new RegExp(`Invite (emailed to|created for) ${guest.email.replace(/[.+]/g, '\\$&')} \\(Can comment\\)`))).toBeVisible();
  await expect(dialog.locator('.sp-row', { hasText: guest.email })).toHaveCount(0);
  await expect(box).toHaveValue('');
});

// Sol confirmation pass (2026-11-28): with JOTBURY_GUESTS off the web app must make no guest request at all (main makes
// none); the capability comes from /auth/me. With the flag on, members still load their shared pages.
test('the app asks for shared pages only when the server has guests on', async ({ page, request }) => {
  const sharedCalls: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/me/shared-pages') sharedCalls.push(r.url());
  });
  const owner = await newUser(request, 'Flag Owner');
  const guests = await serverHasGuests(request, owner);
  await loginViaUi(page, owner);
  const title = uniqueTitle('Flag parity');
  await createPageViaUi(page, title);
  await openShare(page);
  // A reload runs the stored-session path (/auth/me first, then workspaces).
  await page.reload();
  await expect(page.getByText(title).first()).toBeVisible();
  await page.waitForLoadState('networkidle');
  if (guests) expect(sharedCalls.length).toBeGreaterThan(0);
  else expect(sharedCalls).toEqual([]);
});
