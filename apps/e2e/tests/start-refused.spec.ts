import type { Page, Route } from '@playwright/test';
import { expireStoredAccess, loginViaUi, newUser, readSession, serverHasGuests } from '../helpers.ts';
import { expect, test } from './fixtures.ts';
import { authz, bodyOf, clickInSidebar, expectEditable, expectLines, guestOf, guestOnlyUser, line, loginGuest, newSafePage, passTimeUntil, typeAtEnd, untilOver } from './live-page.ts';

// Twenty tabs that start together ask for more than one person may in a minute. One question that was refused, "who is
// signed in", was taken for "nobody", and that ended the sign-in of every tab. (23 December 2026)

const REFUSED: [string, (route: Route) => Promise<void>][] = [
  ['too many requests', (route) => route.fulfill({ status: 429, headers: { 'retry-after': '3' }, json: { error: 'too many requests' } })],
  ['the server is starting', (route) => route.fulfill({ status: 503, json: { error: 'not now' } })],
  ['no connection', (route) => route.abort('internetdisconnected')],
];
const signInForm = (page: Page) => page.getByRole('button', { name: 'Sign in' });
const path = (route: Route) => new URL(route.request().url()).pathname;

/** The first time this page asks for each of these, it is refused. */
async function refuseFirst(page: Page, paths: string[], refuse: (route: Route) => Promise<void>): Promise<Set<string>> {
  const refused = new Set<string>();
  await page.route('**/api/**', (route) => {
    if (route.request().method() !== 'GET' || !paths.includes(path(route)) || refused.has(path(route))) return route.fallback();
    refused.add(path(route));
    return refuse(route);
  });
  return refused;
}

for (const [why, refuse] of REFUSED) {
  test(`a tab whose start is refused (${why}) opens its page a little later, and no tab is signed out`, async ({ page, context, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, [line('Plan')]);
    await loginViaUi(page, owner);
    const session = await readSession(page);
    const tab = await context.newPage();
    await tab.clock.install();
    const start = ['/api/auth/me', '/api/workspaces', '/api/pages', `/api/pages/${plan.id}`, `/api/workspaces/${plan.workspaceId}/teamspaces`];
    const refused = await refuseFirst(tab, start, refuse);
    await tab.goto(`/page/${plan.id}`);
    await passTimeUntil(tab, async () => {
      expect(await signInForm(tab).count(), 'signed out').toBe(0);
      expect(await tab.getByText('Page not found').count(), 'not found').toBe(0);
      return (await bodyOf(tab).getAttribute('contenteditable', { timeout: 200 }).catch(() => null)) === 'true';
    });
    // The list of pages may be here before the page is asked for again, never before it was asked for the first time.
    expect([...refused].sort()).toEqual(start.sort());
    await expect(tab.locator('.sidebar .page-name', { hasText: plan.title }).first()).toBeVisible();
    expect(await readSession(tab)).toEqual(session);
    await expect(signInForm(page)).toHaveCount(0);
    await typeAtEnd(tab, ' B');
    await expectLines(request, plan, [tab], ['Plan B']);
  });
}

test('a page can be edited live while everything beside it is refused', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Plan')]);
  await loginViaUi(page, owner);
  let refused = 0;
  await page.route(/\/(members|backlinks|comments|ancestors|notifications|teamspaces|favorites|recent|visit|shared-pages)(\?|$)/, (route) => {
    refused += 1;
    return REFUSED[0][1](route);
  });
  await page.goto(`/page/${plan.id}`);
  await untilOver(page, 'live');
  await typeAtEnd(page, ' B');
  await expectLines(request, plan, [page], ['Plan B']);
  expect(refused).toBeGreaterThanOrEqual(9);
});

test('when the server does not accept the sign-in, the tab asks for a new one', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  await loginViaUi(page, owner);
  await page.route('**/api/workspaces', (route) => route.fulfill({ status: 403, json: { error: 'forbidden' } }));
  await page.reload();
  await expect(signInForm(page)).toBeVisible();
  expect(await readSession(page)).toBeNull();
});

test('a start whose sign-in cannot be renewed just now goes on when it can', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Plan')]);
  await loginViaUi(page, owner);
  await expireStoredAccess(page);
  let renewals = 0;
  await page.route('**/api/auth/refresh', (route) => (++renewals > 2 ? route.fallback() : REFUSED[0][1](route)));
  await page.clock.install();
  await page.goto(`/page/${plan.id}`);
  await passTimeUntil(page, async () => {
    expect(await signInForm(page).count(), 'signed out').toBe(0);
    return (await bodyOf(page).getAttribute('contenteditable', { timeout: 200 }).catch(() => null)) === 'true';
  });
  expect(renewals).toBe(3);
});

test('a page that is chosen while the one in the address is refused stays open', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const [plan, other] = [await newSafePage(request, owner, [line('Plan')]), await newSafePage(request, owner, [line('Other')])];
  await loginViaUi(page, owner);
  await page.clock.install();
  // As with a page of another workspace: the list does not have it.
  await page.route('**/api/pages?*', async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: ((await answer.json()) as { id: string }[]).filter(({ id }) => id !== plan.id) });
  });
  const refused = await refuseFirst(page, [`/api/pages/${plan.id}`], REFUSED[0][1]);
  await page.goto(`/page/${plan.id}`);
  await page.locator('.sidebar .page-name', { hasText: other.title }).first().click();
  await expect(page).toHaveURL(new RegExp(other.id));
  let passed = 0;
  await passTimeUntil(page, async () => ++passed > 30);
  expect(refused.size).toBe(1);
  await expect(page).toHaveURL(new RegExp(other.id));
  await expect(bodyOf(page)).toHaveText('Other');
});

test('a start asks for little: at most 20 requests, and 14 in the background, where the rest waits until it is seen', async ({ page, context, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Plan')]);
  await loginViaUi(page, owner);
  // What counts towards the 300 a minute of a person. The tickets for live editing have a limit of their own.
  const start = async (hidden: boolean) => {
    const tab = await context.newPage();
    if (hidden)
      await tab.addInitScript(() => {
        let is = true;
        Object.defineProperty(document, 'hidden', { get: () => is });
        Object.defineProperty(document, 'visibilityState', { get: () => (is ? 'hidden' : 'visible') });
        addEventListener('look', () => {
          is = false;
          document.dispatchEvent(new Event('visibilitychange'));
        });
      });
    const asked: string[] = [];
    tab.on('websocket', () => asked.push('live editing'));
    tab.on('request', (r) => {
      const what = new URL(r.url()).pathname;
      if (what.startsWith('/api/') && what !== '/api/collab/ticket') asked.push(what.split('/').at(-1)!);
    });
    await tab.goto(`/page/${plan.id}`);
    await untilOver(tab, 'live');
    await tab.waitForLoadState('networkidle');
    return { tab, asked };
  };
  const seen = await start(false);
  expect(seen.asked.length, seen.asked.join(' ')).toBeLessThanOrEqual(20);
  const background = await start(true);
  expect(background.asked.length, background.asked.join(' ')).toBeLessThanOrEqual(14);
  const beside = ['ancestors', 'backlinks', 'comments', 'members', 'notifications', 'recent'];
  for (const what of beside) expect(seen.asked).toContain(what);
  for (const what of beside) expect(background.asked).not.toContain(what);
  await background.tab.evaluate(() => window.dispatchEvent(new Event('look')));
  for (const what of beside) await expect.poll(() => background.asked).toContain(what);
});

test('a member opens a link to a page shared with them and the list is refused: it opens later, but not over a page they work in', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Plan')]);
  if (!(await serverHasGuests(request, owner))) return;
  const member = await guestOf(request, plan, 'editor', 'Mia Member');
  const own = await newSafePage(request, member, [line('Mine')]);
  await loginViaUi(page, member);
  await page.clock.install();
  let refusing = true;
  await page.route('**/api/me/shared-pages', (route) => (refusing ? REFUSED[0][1](route) : route.fallback()));
  const listed = async () => (await page.getByLabel('Shared with me').count()) > 0;

  await page.goto(`/?page=${plan.id}`);
  await clickInSidebar(page, own.title);
  await untilOver(page, 'live');
  await typeAtEnd(page, ' B');
  refusing = false;
  await passTimeUntil(page, listed);
  await page.keyboard.type('C'); // still in the text
  await expectLines(request, own, [page], ['Mine BC']);
  await expect(page).toHaveURL(new RegExp(own.id));

  refusing = true;
  await page.goto(`/?page=${plan.id}`);
  await expect(page.locator('.sidebar .page-name', { hasText: own.title })).toBeVisible();
  refusing = false;
  await passTimeUntil(page, listed);
  await expect(bodyOf(page)).toHaveText('Plan');
});

test('somebody who is only a guest: a refused start is not "nothing is shared with you"', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Plan')]);
  if (!(await serverHasGuests(request, owner))) {
    expect((await request.get('/api/me/shared-pages', { headers: authz(owner) })).status()).toBe(404);
    return;
  }
  const guest = await guestOnlyUser(request, owner, plan.id, 'editor', 'Gus Guest');
  await page.goto('/');
  await loginGuest(page, guest);
  await page.clock.install();
  const refused = await refuseFirst(page, ['/api/me/shared-pages', `/api/pages/${plan.id}`], REFUSED[0][1]);
  await page.reload();
  await passTimeUntil(page, async () => {
    expect(await page.getByText('no longer shared').count(), 'not shared').toBe(0);
    return (await bodyOf(page).count()) > 0;
  });
  await expectEditable(page);
  expect(refused.size).toBe(2);
});
