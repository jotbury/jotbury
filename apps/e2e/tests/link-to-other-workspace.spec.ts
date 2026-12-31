import { expect, test } from './fixtures.ts';
import type { Page, Response } from '@playwright/test';
import { createDocPage, paragraph, workspaceIdOf } from './editor-helpers.ts';
import { acceptWorkspaceInviteFromInbox, loginViaUi, newUser, serverHasGuests } from '../helpers.ts';
import { authz, guestOf, line, newSafePage } from './live-page.ts';

/** Until the page has the whole answer, by the browser's own account. Playwright's `finished()` says so too, but while a page loads it now and
 *  then never comes, with the answer long there and the page right (the release check of 29 December, and 3 times in repeated runs). */
async function complete(page: Page, answer: Promise<Response>) {
  const url = (await answer).url();
  await page.waitForFunction((name) => performance.getEntriesByName(name).some((e) => (e as PerformanceResourceTiming).responseEnd > 0), url);
}

// The link in an email or a message is a page address. It must open the page also when this browser last used another
// workspace, however late the page list of that workspace arrives.

for (const late of ['the page', 'the page list of the last workspace', 'nothing'] as const) {
  test(`a link opens a page of another workspace than the last one used (${late} is slow)`, async ({ page, request }) => {
    const owner = await newUser(request, 'Lena Linker');
    const reader = await newUser(request, 'Rik Reader');
    const last = await workspaceIdOf(request, reader);
    const workspaceId = await workspaceIdOf(request, owner);
    const invited = await request.post('/api/invites', {
      headers: { Authorization: `Bearer ${owner.accessToken}` },
      data: { workspaceId, email: reader.email, role: 'editor' },
    });
    expect(invited.ok(), await invited.text()).toBeTruthy();
    await acceptWorkspaceInviteFromInbox(request, reader);
    const pageId = await createDocPage(request, owner, [paragraph('Linked text')]);

    await loginViaUi(page, reader);
    await page.evaluate((id) => localStorage.setItem('jotbury.activeWorkspaceId', id), last);
    const listOf = (id: string) => (url: URL) => url.pathname === '/api/pages' && url.searchParams.get('workspaceId') === id;
    const thePage = (url: URL) => url.pathname === `/api/pages/${pageId}`;
    // The slow answer is held back until the other one, and everything that follows from it, has reached the browser.
    const [slow, before] = late === 'the page' ? [thePage, listOf(last)] : [listOf(last), listOf(workspaceId)];
    const slowArrived = page.waitForResponse((res) => slow(new URL(res.url())));
    if (late !== 'nothing') {
      const beforeArrived = page.waitForResponse((res) => before(new URL(res.url())));
      await page.route(slow, async (route) => {
        await complete(page, beforeArrived);
        await route.continue();
      });
    }
    await page.goto(`/page/${pageId}`);
    await complete(page, slowArrived);

    await expect(page.locator('.ProseMirror')).toHaveText('Linked text');
    await expect(page.locator('.sidebar .page-row.active')).toContainText('Editor');
    await expect(page.getByRole('button', { name: "Lena Linker's workspace" })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`/page/${pageId}`);
  });
}

// A guest with a workspace of their own: the page shared with them is in none of the lists this browser reads.
for (const late of ['the page', 'the page list', 'nothing'] as const) {
  test(`a guest opens the link of the page shared with them (${late} is slow)`, async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, [line('Shared text')]);
    if (!(await serverHasGuests(request, owner))) {
      const res = await request.post(`/api/pages/${plan.id}/guests`, { headers: authz(owner), data: { email: 'nobody@example.com', role: 'editor' } });
      expect(res.status(), 'guests are off').toBe(404);
      return;
    }
    const guest = await guestOf(request, plan, 'editor', 'Gwen Guest');
    await createDocPage(request, guest);
    await loginViaUi(page, guest);

    const theList = (url: URL) => url.pathname === '/api/pages' && url.searchParams.has('workspaceId');
    const thePage = (url: URL) => url.pathname === `/api/pages/${plan.id}`;
    const [slow, before] = late === 'the page' ? [thePage, theList] : [theList, thePage];
    for (const how of ['opened', 'loaded again'] as const) {
      const slowArrived = page.waitForResponse((res) => slow(new URL(res.url())));
      const beforeArrived = page.waitForResponse((res) => before(new URL(res.url())));
      if (late !== 'nothing') {
        await page.route(slow, async (route) => {
          await complete(page, beforeArrived);
          await route.continue();
        });
      }
      await (how === 'opened' ? page.goto(`/page/${plan.id}`) : page.reload());
      await complete(page, slowArrived);

      // The guest's own page is in the sidebar: the list has been dealt with.
      await expect(page.locator('.sidebar .page-row').filter({ hasText: 'Editor' })).toBeVisible();
      await expect(page.locator('.ProseMirror'), how).toHaveText('Shared text');
      expect(new URL(page.url()).pathname, how).toBe(`/page/${plan.id}`);
      await page.unroute(slow);
    }
  });
}
