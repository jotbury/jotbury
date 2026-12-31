import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, expiredCopy, loginViaUi, newUser, readSession, writeSession } from '../helpers.ts';

// re-check 2026-12-18: tabs share one stored session. When one tab's session ends (signed out, or its
// refresh token refused), every other tab must show the sign-in screen instead of a signed-in UI with no tokens.

test('signing out in one tab signs the other tab out', async ({ page, context, request }) => {
  const user = await newUser(request);
  await loginViaUi(page, user);
  const tabB = await context.newPage();
  await tabB.goto('/');
  await expect(tabB.getByRole('button', { name: 'Compose' })).toBeVisible();

  await chooseWorkspaceMenuItem(tabB, 'Log out');
  await expect(tabB.getByRole('button', { name: 'Sign in' })).toBeVisible();

  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByPlaceholder('Email')).toBeVisible();
});

test('a refused refresh in one tab signs the other tab out', async ({ page, context, request }) => {
  const user = await newUser(request);
  await loginViaUi(page, user);
  const tabB = await context.newPage();
  await tabB.goto('/');
  await expect(tabB.getByRole('button', { name: 'Compose' })).toBeVisible();

  const pair = await readSession(tabB);
  expect(pair).toBeTruthy();
  // Tab B's session is expired and its refresh token refused (unknown to the server, like an expired or revoked one).
  await writeSession(tabB, { access: expiredCopy(pair!.access), refresh: 'not-a-live-refresh-token-0000000000000000000' });
  await tabB.locator('.sidebar').getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(tabB.getByRole('button', { name: 'Sign in' })).toBeVisible();

  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(await readSession(page)).toBeNull();
});

test('a session stored under the two pre-2026-12-18 keys stays signed in and moves to the one key', async ({ page, request }) => {
  const user = await newUser(request);
  await page.goto('/');
  await page.evaluate(
    ([a, r]) => {
      localStorage.setItem('jotbury.accessToken', a);
      localStorage.setItem('jotbury.refreshToken', r);
    },
    [user.accessToken, user.refreshToken] as const,
  );
  await page.reload();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
  expect(await readSession(page)).toEqual({ access: user.accessToken, refresh: user.refreshToken });
  expect(
    await page.evaluate(() => [localStorage.getItem('jotbury.accessToken'), localStorage.getItem('jotbury.refreshToken')]),
  ).toEqual([null, null]);
});
