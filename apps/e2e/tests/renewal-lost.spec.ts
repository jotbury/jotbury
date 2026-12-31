import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { createPageViaUi, expireStoredAccess, loginViaUi, newUser, readSession, uniqueTitle } from '../helpers.ts';

// The server renewed the sign-in, but its answer never reached the browser. The browser still had the used token and
// showed it again: for the server that was theft, and it ended every session of the person.
const LOST: [string, (route: Route, page: Page) => Promise<unknown>][] = [
  ['the connection breaks', (route) => route.abort('connectionreset')],
  ['the network changes', (route) => route.abort('internetdisconnected')],
  ['the page is loaded again before it arrives', (_route, page) => page.reload()],
];

for (const [what, lose] of LOST) {
  test(`the answer to a renewal gets lost because ${what}: nobody is signed out, here or on the phone`, async ({ page, request, browser }) => {
    const user = await newUser(request);
    const phone = await (await browser.newContext()).newPage();
    await loginViaUi(phone, user);
    await loginViaUi(page, user);
    const title = uniqueTitle('Renewal Lost');
    await createPageViaUi(page, title);

    const renewals: number[] = [];
    await page.route('**/api/auth/refresh', async (route) => {
      const answer = await route.fetch(); // the server has done it
      renewals.push(answer.status());
      if (renewals.length === 1) await lose(route, page);
      else await route.fulfill({ response: answer });
    });
    const before = await readSession(page);
    await expireStoredAccess(page);
    await page.locator('.sidebar').getByRole('button', { name: 'Trash', exact: true }).click(); // asks the server

    // Asked again, too, when the page is being loaded at that moment and cannot answer: `poll` would end the test then.
    await expect(async () => expect((await readSession(page))?.refresh ?? 'signed out').not.toBe(before!.refresh)).toPass({ timeout: 5_000 });
    expect(renewals).toEqual([200, 200]);
    await page.reload();
    await expect(page.locator('.sidebar .page-name', { hasText: title }).first()).toBeVisible();

    await expireStoredAccess(page); // the token of the second answer is good for the next renewal
    await page.reload();
    await expect(page.locator('.sidebar .page-name', { hasText: title }).first()).toBeVisible();
    // One more, or two: when the old page is still loading it renews as well, and its answer is lost with the page.
    expect(renewals.length).toBeGreaterThan(2);
    expect(renewals.filter((status) => status !== 200)).toEqual([]);

    await expireStoredAccess(phone);
    await phone.reload();
    await expect(phone.getByRole('button', { name: 'Compose' })).toBeVisible();
    await phone.context().close();
  });
}
