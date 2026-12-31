import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { acceptWorkspaceInviteFromInbox, chooseWorkspaceMenuItem, loginViaUi, newUser, type TestUser } from '../helpers.ts';
import { workspaceIdOf } from './editor-helpers.ts';
import { authz } from './live-page.ts';

// Two people, one after the other, in the same tab without a reload. Whoever signs in second must see nothing of the
// first, whatever was still on its way to them when they signed out.

const PRIVATE = 'Salaries of the first person';
const SHARED = 'Plan for everybody';

async function newPage(request: APIRequestContext, user: TestUser, title: string, visibility: 'private' | 'workspace'): Promise<string> {
  const workspaceId = await workspaceIdOf(request, user);
  const res = await request.post(`/api/workspaces/${workspaceId}/pages`, { headers: authz(user), data: { title, visibility } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

/** Holds back the first answer for `address` until the returned function is called, which waits until it has arrived. */
async function holdFirst(page: Page, address: (url: URL) => boolean, status?: number): Promise<{ asked: Promise<unknown>; release: () => Promise<void> }> {
  let go!: () => void;
  const released = new Promise<void>((resolve) => (go = resolve));
  const asked = page.waitForRequest((r) => address(new URL(r.url())));
  await page.route(
    address,
    async (route) => {
      const answer = status === undefined ? await route.fetch() : { status, body: '{}' };
      await released;
      await route.fulfill('ok' in answer ? { response: answer } : answer);
    },
    { times: 1 },
  );
  return {
    asked,
    release: async () => {
      const arrived = (await asked).response();
      go();
      await (await arrived)?.finished();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    },
  };
}

const isList = (url: URL) => url.pathname === '/api/pages' && url.searchParams.has('workspaceId');

/** The next person signs in on the form this tab shows. */
async function signInHere(page: Page, user: TestUser): Promise<void> {
  await page.getByPlaceholder('Email').fill(user.email);
  await page.getByPlaceholder('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
}

const everythingShown = (page: Page): Promise<string> =>
  page.evaluate(() =>
    [document.title, location.href, document.body.innerText, ...[...document.querySelectorAll('input, textarea')].map((e) => (e as HTMLInputElement).value)].join('\n'),
  );

const row = (page: Page, title: string) => page.locator('.sidebar .page-row').filter({ hasText: title });

async function twoColleagues(request: APIRequestContext): Promise<{ first: TestUser; second: TestUser; secret: string }> {
  const first = await newUser(request, 'Ann First');
  const second = await newUser(request, 'Bob Second');
  const invited = await request.post('/api/invites', {
    headers: authz(first),
    data: { workspaceId: await workspaceIdOf(request, first), email: second.email, role: 'editor' },
  });
  expect(invited.ok(), await invited.text()).toBeTruthy();
  await acceptWorkspaceInviteFromInbox(request, second);
  await newPage(request, first, SHARED, 'workspace');
  return { first, second, secret: await newPage(request, first, PRIVATE, 'private') };
}

for (const when of ['while nobody is signed in', 'after the next person has signed in'] as const) {
  test(`a page the first person had asked for arrives ${when}: the next person does not get it`, async ({ page, request }) => {
    const first = await newUser(request, 'Ann First');
    const second = await newUser(request, 'Cleo Second');
    const secret = await newPage(request, first, PRIVATE, 'private');
    await newPage(request, second, 'Her own page', 'private');
    await loginViaUi(page, first);
    const thePage = await holdFirst(page, (url) => url.pathname === `/api/pages/${secret}`);
    await page.goto(`/page/${secret}`);
    await thePage.asked;
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    if (when === 'while nobody is signed in') await thePage.release();
    await signInHere(page, second);
    await expect(row(page, 'Her own page')).toBeVisible();
    if (when !== 'while nobody is signed in') await thePage.release();
    const shown = await everythingShown(page);
    expect(shown).not.toContain(PRIVATE);
    expect(shown).not.toContain(secret);
  });
}

test('the page list of the first person arrives after a colleague has signed in: their private titles are not shown', async ({ page, request }) => {
  const { first, second } = await twoColleagues(request);
  await loginViaUi(page, first);
  const list = await holdFirst(page, isList);
  await page.reload();
  await list.asked;
  await chooseWorkspaceMenuItem(page, 'Log out');
  await signInHere(page, second);
  await expect(row(page, SHARED)).toBeVisible();
  await list.release();
  expect(await everythingShown(page)).not.toContain(PRIVATE);
  await expect(row(page, SHARED)).toBeVisible();
});

test('until the list of the next person has arrived, nothing of the first person is shown in its place', async ({ page, request }) => {
  const { first, second, secret } = await twoColleagues(request);
  await loginViaUi(page, first);
  await expect(row(page, PRIVATE)).toBeVisible();
  await chooseWorkspaceMenuItem(page, 'Log out');
  const list = await holdFirst(page, isList);
  await signInHere(page, second);
  await list.asked;
  const shown = await everythingShown(page);
  expect(shown).not.toContain(PRIVATE);
  expect(shown).not.toContain(secret);
  await list.release();
  await expect(row(page, SHARED)).toBeVisible();
  await expect(row(page, PRIVATE)).toHaveCount(0);
});

for (const [what, address] of [
  ['who is signed in', '/api/auth/me'],
  ['the workspaces', '/api/workspaces'],
] as const) {
  test(`the first person's request for ${what} fails late: the next person stays signed in`, async ({ page, context, request }) => {
    const first = await newUser(request, 'Ann First');
    const second = await newUser(request, 'Cleo Second');
    await newPage(request, second, 'Her own page', 'private');
    await loginViaUi(page, first);
    const held = await holdFirst(page, (url) => url.pathname === address, 503);
    await page.reload();
    await held.asked;
    const otherTab = await context.newPage();
    await otherTab.goto('/');
    await chooseWorkspaceMenuItem(otherTab, 'Log out');
    await signInHere(page, second);
    await held.release();
    await row(page, 'Her own page').click();
    await expect(page.getByLabel('Page title')).toHaveValue('Her own page');
    await page.reload();
    await expect(row(page, 'Her own page')).toBeVisible();
  });
}

test('what somebody types on the sign-in form stays when another tab signs out', async ({ page, context, request }) => {
  const user = await newUser(request);
  await page.goto('/');
  await page.getByPlaceholder('Email').fill(user.email);
  await page.getByPlaceholder('Password').fill(user.password);
  const otherTab = await context.newPage();
  await loginViaUi(otherTab, user);
  await chooseWorkspaceMenuItem(otherTab, 'Log out');
  await expect(otherTab.getByPlaceholder('Email')).toHaveValue('');
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await expect(page.getByPlaceholder('Email')).toHaveValue(user.email);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Compose' })).toBeVisible();
});
