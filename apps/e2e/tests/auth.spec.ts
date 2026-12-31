import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, loginViaUi, newUser, readSession } from '../helpers.ts';

test.describe('Authentication', () => {
  test('wrong password shows an error and stays logged out', async ({ page, request }) => {
    const user = await newUser(request);

    await page.goto('/');
    await page.getByPlaceholder('Email').fill(user.email);
    await page.getByPlaceholder('Password').fill('wrong-password-123');
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.locator('.auth-card .error')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  });

  test('valid login lands in workspace, reload keeps session, sign out returns to login', async ({
    page,
    request,
  }) => {
    const user = await newUser(request);

    await loginViaUi(page, user);
    await expect(page.getByRole('heading', { name: 'Jotbury', level: 1 })).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).not.toBeVisible();

    // Pen test L3: signing out ends the session on the server too, so the access token this tab held stops working
    // at once (before the fix the client only cleared local storage and the token kept working for 15 minutes).
    const oldToken = (await readSession(page))?.access;
    expect(oldToken).toBeTruthy();
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect
      .poll(async () => (await request.get('/api/auth/me', { headers: { authorization: `Bearer ${oldToken}` } })).status())
      .toBe(401);
  });
});
