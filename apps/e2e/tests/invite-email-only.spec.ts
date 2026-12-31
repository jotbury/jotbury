import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser } from '../helpers.ts';

// Audit WH-04: an invite link is emailed and never shown to an ordinary inviter, because whoever holds it can act as
// the invitee. Review of gap 9 (2026-12-18): that now holds for EVERY address, or the dialog would tell the
// inviter which addresses already have an account. An existing account and a new address get the same dialog: no
// link, nothing to copy, the same message. (Instance admins keep the link: invite-link-instance-admin.test.ts.)
test('an ordinary inviter sees the same email-only answer for a new address and an existing account', async ({ page, request }) => {
  const owner = await newUser(request, 'Invite Owner');
  const existing = await newUser(request, 'Existing Person');
  const fresh = `fresh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`;

  await loginViaUi(page, owner);
  await page.locator('button', { has: page.locator('.ws-switcher-name') }).click();
  await page.getByRole('menuitem', { name: 'Members', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Members' });
  await expect(dialog).toBeVisible();

  const messages: string[] = [];
  for (const email of [fresh, existing.email]) {
    await dialog.getByLabel('Invitee email', { exact: true }).fill(email);
    await dialog.getByRole('button', { name: 'Invite', exact: true }).click();
    const banner = dialog.locator('.invite-created-banner');
    await expect(banner.getByText(`Invite created for ${email}`)).toBeVisible();
    await expect(dialog.locator('.invite-link-code')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Copy link' })).toHaveCount(0);
    messages.push((await banner.locator('.invite-created-info .muted').innerText()).trim());
  }
  expect(messages[1]).toBe(messages[0]);
  // Both rows in the pending list are labelled the same way too.
  await expect(dialog.getByText('Emailed', { exact: true })).toHaveCount(2);
});
