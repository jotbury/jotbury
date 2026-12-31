import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { newUser } from '../helpers.ts';
import { authz, bodyOf, line, newSafePage, saveOverRest, storedLines, type SafePage } from './live-page.ts';

// Somebody writes through a public edit link and a save fails. The page tries again by itself with the newest text,
// when the server asks for it or could not be reached; after a refusal only the next change is sent.

const SAVES = '**/api/share/*/blocks';

/** A page with one line of text (or one that nobody has written yet), opened through a public link that allows editing. */
async function openEditLink(page: Page, request: APIRequestContext, text = 'Hello'): Promise<SafePage> {
  const shared = await newSafePage(request, await newUser(request), text ? [line(text)] : null);
  const res = await request.post(`/api/pages/${shared.id}/share`, { headers: authz(shared.owner), data: { permission: 'edit' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const { token } = (await res.json()) as { token: string };
  await page.goto(`/p/${token}`);
  await expect(page.getByText('You can edit this page')).toBeVisible();
  await expect(bodyOf(page)).toHaveText(text);
  return shared;
}

const typeAtEnd = async (page: Page, text: string): Promise<void> => {
  await bodyOf(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(text);
};

test('opening a page through an edit link saves nothing', async ({ page, request }) => {
  let saves = 0;
  await page.route(SAVES, async (route) => {
    saves += 1;
    await route.continue();
  });
  await openEditLink(page, request);
  await page.waitForTimeout(1500); // a change is saved after 0.6 seconds
  expect(saves).toBe(0);
  await expect(page.locator('.save-status')).toHaveText('');
});

test('a save the server could not do is repeated by itself, one at a time, with the newest text', async ({ page, request }) => {
  const shared = await openEditLink(page, request);
  const sent: Array<{ at: number; text: string }> = [];
  let open = 0;
  let mostOpen = 0;
  await page.route(SAVES, async (route: Route) => {
    mostOpen = Math.max(mostOpen, ++open);
    sent.push({ at: Date.now(), text: route.request().postData() ?? '' });
    if (sent.length <= 2) {
      await new Promise((resolve) => setTimeout(resolve, 1500)); // slower than the pause after which the page saves
      await route.fulfill({ status: 503, headers: { 'retry-after': '2' }, json: { error: 'nothing was changed' } });
    } else {
      await route.continue();
    }
    open -= 1;
  });

  await typeAtEnd(page, ' one');
  await expect.poll(() => sent.length).toBe(1);
  await page.keyboard.type(' two'); // while the first save is on its way; nothing is typed after this
  await expect(page.locator('.save-status')).toHaveText('Saving…');
  await expect(page.locator('.save-status')).toHaveText('Saved', { timeout: 15_000 });

  expect(await storedLines(request, shared)).toEqual(['Hello one two']);
  expect(sent).toHaveLength(3);
  expect(sent[1].text).toContain('Hello one two');
  expect(mostOpen).toBe(1);
  // Each answer took 1.5 seconds and asked for 2 more.
  expect(sent[1].at - sent[0].at).toBeGreaterThanOrEqual(3400);
  expect(sent[2].at - sent[1].at).toBeGreaterThanOrEqual(3400);
});

for (const how of ['the browser is offline', 'the connection is refused'] as const) {
  /** From here on nothing gets through to the server; the returned function ends that. */
  async function cutOff(page: Page): Promise<() => Promise<void>> {
    if (how === 'the browser is offline') {
      await page.context().setOffline(true);
      return () => page.context().setOffline(false);
    }
    await page.route('**/api/share/**', (route) => route.abort('connectionrefused'));
    return () => page.unroute('**/api/share/**');
  }

  test(`${how} for half a minute, and nothing more is typed: the words are stored once it is over`, async ({ page, request }) => {
    await page.clock.install();
    const shared = await openEditLink(page, request);
    const back = await cutOff(page);
    let failed = 0;
    page.on('requestfailed', (r) => void (failed += r.url().includes('/share/') ? 1 : 0));
    await typeAtEnd(page, ' offline');
    await expect.poll(() => failed).toBe(1);
    // After 1, 2, 4, 8 and 16 seconds.
    await expect.poll(async () => (await page.clock.runFor(1000), failed), { intervals: [100], timeout: 20_000 }).toBe(6);
    await expect(page.locator('.save-status')).toHaveText('Saving…');
    await back();
    // Nobody tells the page that the server can be reached again: then it takes until the next try, 30 seconds at most.
    if (how === 'the connection is refused') await page.clock.runFor(30_000);
    await expect(page.locator('.save-status')).toHaveText('Saved');
    expect(await storedLines(request, shared)).toEqual(['Hello offline']);
  });

  test(`${how}, and somebody else writes meanwhile: the visitor is asked, and nothing is replaced`, async ({ page, request }) => {
    const shared = await openEditLink(page, request);
    const back = await cutOff(page);
    const failed = page.waitForEvent('requestfailed', (r) => r.url().includes('/share/'));
    await typeAtEnd(page, ' offline');
    await failed;
    await saveOverRest(request, shared, [line('Written by somebody else')]);
    await back();
    await expect(page.getByText('Someone else changed this page while you were editing.')).toBeVisible({ timeout: 10_000 });
    let sent = 0;
    page.on('request', (r) => void (sent += r.url().includes('/share/') ? 1 : 0));
    await page.waitForTimeout(4000);
    expect(sent, 'nothing is sent while the question is open').toBe(0);
    await expect(bodyOf(page)).toHaveText('Hello offline');
    expect(await storedLines(request, shared)).toEqual(['Written by somebody else']);
  });
}

test('when the link was switched off meanwhile, the text is not sent again and stays on the screen', async ({ page, request }) => {
  const shared = await openEditLink(page, request);
  const res = await request.delete(`/api/pages/${shared.id}/share`, { headers: authz(shared.owner) });
  expect(res.ok(), await res.text()).toBeTruthy();
  const answers: number[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/share/') && r.request().method() === 'POST') answers.push(r.status());
  });
  await typeAtEnd(page, ' too late');
  await expect.poll(() => answers).toEqual([404]);
  await page.waitForTimeout(4000);
  expect(answers).toEqual([404]);
  await expect(bodyOf(page)).toHaveText('Hello too late');
  await expect(page.locator('.save-status')).toHaveText('Saving…');
  expect(await storedLines(request, shared)).toEqual(['Hello']);
});

test('the first words on a page nobody has written are stored, and called saved only then', async ({ page, request }) => {
  const shared = await openEditLink(page, request, '');
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/share/*/blocks', async (route) => {
    await held;
    await route.continue();
  });
  await typeAtEnd(page, 'first words');
  await page.waitForTimeout(1500);
  expect(await storedLines(request, shared)).toEqual([]);
  await expect(page.locator('.save-status')).toHaveText('Saving…');
  answer();
  await expect(page.locator('.save-status')).toHaveText('Saved');
  expect(await storedLines(request, shared)).toEqual(['first words']);
});
