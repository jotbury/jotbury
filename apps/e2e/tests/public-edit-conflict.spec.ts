import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { authz, expectEditable, expectFrozen, line, openEditLink as openWith, openLink, saveOverRest, shownLines, storedLines, typeAtEnd, type SafePage } from './live-page.ts';

// Somebody writes through a public edit link while somebody else changes the page. Nothing is replaced that the visitor
// has not seen: the visitor chooses, and what is replaced then stays in the page history.

const CONFLICT = 'Someone else changed this page while you were editing.';
const SAVES = '**/api/share/*/blocks';
const PAGE = '**/api/share/*';
const TEXT = ['Meet at nine', 'Bring the plan'];
const WRITING = 'Someone is writing on this page right now. Your words are still here: try again in a moment.';
const loadTheirs = (page: Page) => page.getByRole('button', { name: 'Load their version' });
const keepMine = (page: Page) => page.getByRole('button', { name: 'Keep mine' });
const status = (page: Page) => page.locator('.save-status');
const openEditLink = (page: Page, request: APIRequestContext, lines: string[] | null = TEXT) => openWith(page, request, lines && lines.map(line));

/** The visitor has typed 'mine' on a page that a member has changed meanwhile. */
async function changedMeanwhile(page: Page, request: APIRequestContext) {
  const shared = await openEditLink(page, request);
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  await saveOverRest(request, shared, ['Meet at ten', TEXT[1]].map(line));
  await typeAtEnd(page, ', mine');
  await expect(page.getByText(CONFLICT)).toBeVisible();
  return shared;
}
const MINE = [TEXT[0], `${TEXT[1]}, mine`];
const THEIRS = ['Meet at ten', TEXT[1]];

async function history(request: APIRequestContext, shared: SafePage): Promise<string[]> {
  const { items } = (await (await request.get(`/api/pages/${shared.id}/versions`, { headers: authz(shared.owner) })).json()) as { items: { id: string }[] };
  return Promise.all(items.map(async ({ id }) => (await request.get(`/api/pages/${shared.id}/versions/${id}`, { headers: authz(shared.owner) })).text()));
}

test('a change by somebody else is not replaced: the visitor is asked, keeps the text, and nothing is sent before the choice', async ({ page, request }) => {
  const shared = await changedMeanwhile(page, request);
  let saves = 0;
  await page.route(SAVES, async (route: Route) => {
    saves += 1;
    await route.continue();
  });
  await expect(status(page)).toHaveText('');
  await page.keyboard.type(' too');
  await page.waitForTimeout(1500); // a change is saved after 0.6 seconds
  expect(saves).toBe(0);
  await expect(status(page)).toHaveText('');
  expect(await shownLines(page)).toEqual([MINE[0], `${MINE[1]} too`]);
  expect(await storedLines(request, shared)).toEqual(THEIRS);
});

test('what is typed while the refused save is on its way stays too, and nothing claims to be saving it', async ({ page, request }) => {
  const shared = await openEditLink(page, request);
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  await saveOverRest(request, shared, THEIRS.map(line));
  let saves = 0;
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(SAVES, async (route) => {
    saves += 1;
    await held;
    await route.continue();
  });
  await typeAtEnd(page, ', mine');
  await expect.poll(() => saves).toBe(1);
  await page.keyboard.type(' too');
  await expect(status(page)).toHaveText('Saving…');
  answer();
  await expect(page.getByText(CONFLICT)).toBeVisible();
  await page.waitForTimeout(1500);
  expect(saves).toBe(1);
  await expect(status(page)).toHaveText('');
  expect(await shownLines(page)).toEqual([MINE[0], `${MINE[1]} too`]);
  // Nothing goes on trying behind the question: it would save their version once more.
  await loadTheirs(page).click();
  await expect.poll(() => shownLines(page)).toEqual(THEIRS);
  await page.waitForTimeout(4500);
  expect(saves).toBe(1);
});

test('somebody else has removed the whole text: "Load their version" shows an empty page, and writing starts afresh', async ({ page, request }) => {
  const shared = await openEditLink(page, request);
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  const blocks = (await (await request.get(`/api/pages/${shared.id}/blocks`, { headers: authz(shared.owner) })).json()) as { id: string }[];
  const removed = await request.delete(`/api/blocks/${blocks[0].id}`, { headers: authz(shared.owner) });
  expect(removed.ok(), await removed.text()).toBeTruthy();
  await typeAtEnd(page, ', mine');
  await page.getByRole('button', { name: 'Load their version' }).click();
  await expect.poll(() => shownLines(page)).toEqual([]);
  await typeAtEnd(page, 'afresh');
  await expect.poll(() => storedLines(request, shared)).toEqual(['afresh']);
  await expect(status(page)).toHaveText('Saved');
});

test('"Load their version" shows it, undo does not bring the other text back, and typing goes on from it', async ({ page, request }) => {
  const shared = await changedMeanwhile(page, request);
  await page.getByRole('button', { name: 'Load their version' }).click();
  await expect.poll(() => shownLines(page)).toEqual(THEIRS);
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
  await page.getByText(THEIRS[1]).click();
  await page.keyboard.press('End');
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.type(' and pens');
  await expect.poll(() => storedLines(request, shared)).toEqual([THEIRS[0], `${THEIRS[1]} and pens`]);
  await expect(status(page)).toHaveText('Saved');
});

test('"Keep mine" stores it, with what is typed meanwhile, and their version stays in the history', async ({ page, request }) => {
  const shared = await changedMeanwhile(page, request);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route(SAVES, async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expect(keepMine(page)).toBeDisabled();
  await expect(loadTheirs(page)).toBeDisabled();
  await loadTheirs(page).click({ force: true });
  await typeAtEnd(page, ' too');
  answer();
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
  await expect.poll(() => storedLines(request, shared)).toEqual([MINE[0], `${MINE[1]} too`]);
  await expect(status(page)).toHaveText('Saved');
  expect((await history(request, shared)).some((entry) => entry.includes('Meet at ten'))).toBe(true);
});

test('either choice can fail: it says so, nothing is lost, and it can be made again', async ({ page, request }) => {
  const shared = await changedMeanwhile(page, request);
  await page.route(PAGE, (route) => route.abort());
  await page.getByRole('button', { name: 'Load their version' }).click();
  await expect(page.getByText('Could not load the latest version.')).toBeVisible();
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expect(page.getByText('Could not save your version.')).toBeVisible();
  expect(await shownLines(page)).toEqual(MINE);
  expect(await storedLines(request, shared)).toEqual(THEIRS);
  await page.unroute(PAGE);
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expect.poll(() => storedLines(request, shared)).toEqual(MINE);
});

test('a page nobody has written yet: the first words are stored; the second visitor is asked', async ({ page, browser, request }) => {
  const shared = await openEditLink(page, request, null);
  const context = await browser.newContext();
  const second = await context.newPage();
  await openLink(second, shared.link);
  await typeAtEnd(page, 'first words');
  await expect.poll(() => storedLines(request, shared)).toEqual(['first words']);
  await expect(status(page)).toHaveText('Saved');
  await page.keyboard.type(' and more');
  await expect.poll(() => storedLines(request, shared)).toEqual(['first words and more']);
  await typeAtEnd(second, 'me too');
  await expect(second.getByText(CONFLICT)).toBeVisible();
  expect(await storedLines(request, shared)).toEqual(['first words and more']);
  await second.getByRole('button', { name: 'Load their version' }).click();
  await expect.poll(() => shownLines(second)).toEqual(['first words and more']);
  await context.close();
});

test('nobody else was there: a save whose answer got lost is not taken for somebody else’s', async ({ page, request }) => {
  const shared = await openEditLink(page, request);
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  await page.route(SAVES, async (route) => {
    await route.fetch(); // it arrives and is stored
    await route.abort();
  }, { times: 1 });
  await typeAtEnd(page, ' A');
  await expect.poll(() => storedLines(request, shared)).toEqual([TEXT[0], `${TEXT[1]} A`]);
  await page.waitForTimeout(300);
  await page.keyboard.type('B');
  await expect.poll(() => storedLines(request, shared)).toEqual([TEXT[0], `${TEXT[1]} AB`]);
  await expect(status(page)).toHaveText('Saved');
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
});

for (const refusal of [400, 413]) {
  test(`a save refused for what it contains (${refusal}) says so and is not repeated; the next change is sent`, async ({ page, request }) => {
    const shared = await openEditLink(page, request);
    await expect.poll(() => shownLines(page)).toEqual(TEXT);
    let saves = 0;
    await page.route(SAVES, async (route) => {
      saves += 1;
      if (saves === 1) await route.fulfill({ status: refusal, json: { error: 'too large' } });
      else await route.continue();
    });
    await typeAtEnd(page, ' A');
    await expect(status(page)).toHaveText('Could not save that change.');
    await page.waitForTimeout(3000);
    expect(saves).toBe(1);
    await page.keyboard.type('B');
    await expect.poll(() => storedLines(request, shared)).toEqual([TEXT[0], `${TEXT[1]} AB`]);
    await expect(status(page)).toHaveText('Saved');
  });
}

test('a browser that has no crypto.randomUUID (Safari before 15.4) shows both kinds of link and saves', async ({ page, request }) => {
  await page.addInitScript(() => delete (Crypto.prototype as Partial<Crypto>).randomUUID);
  const shared = await openEditLink(page, request);
  expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe('undefined');
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  await typeAtEnd(page, ', mine');
  await expect.poll(() => storedLines(request, shared)).toEqual(MINE);
  await expect(status(page)).toHaveText('Saved');
  const res = await request.post(`/api/pages/${shared.id}/share`, { headers: authz(shared.owner), data: { permission: 'view' } });
  await page.goto(`/p/${((await res.json()) as { token: string }).token}`);
  await expect(page.getByText('Shared view')).toBeVisible();
  await expect.poll(() => shownLines(page)).toEqual(MINE);
});

test('"Keep mine" while somebody is writing: one click tries five times, then it says why, and can be pressed again', async ({ page, request }) => {
  const shared = await changedMeanwhile(page, request);
  let saves = 0;
  let writing = true;
  await page.route(SAVES, async (route) => {
    saves += 1;
    if (writing) await saveOverRest(request, shared, [line(`theirs ${saves}`)]);
    await route.continue();
    if (saves === 9) writing = false; // four tries of the second click find another version
  });
  await keepMine(page).click();
  await expect(page.getByText(WRITING)).toBeVisible();
  expect(saves).toBe(5);
  expect(await shownLines(page)).toEqual(MINE);
  expect(await storedLines(request, shared)).toEqual(['theirs 5']);
  await keepMine(page).click();
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
  await expect.poll(() => storedLines(request, shared)).toEqual(MINE);
  await expect(status(page)).toHaveText('Saved');
  expect(saves).toBe(10);
  expect((await history(request, shared)).some((entry) => entry.includes('theirs 9'))).toBe(true);
});

for (const arrives of [true, false]) {
  test(`while their version is ${arrives ? 'on its way' : 'on its way and does not come'}, nothing can be typed that would vanish`, async ({ page, request }) => {
    const shared = await changedMeanwhile(page, request);
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    let saves = 0;
    page.on('request', (sent) => (saves += sent.method() === 'POST' && sent.url().endsWith('/blocks') ? 1 : 0));
    await page.route(PAGE, async (route) => {
      await held;
      await (arrives ? route.continue() : route.abort());
    }, { times: 1 });
    await loadTheirs(page).click();
    await expectFrozen(page);
    await expect(loadTheirs(page)).toBeDisabled();
    await expect(keepMine(page)).toBeDisabled();
    await keepMine(page).click({ force: true });
    await page.getByText(MINE[1]).click();
    await page.keyboard.type('vanishes');
    expect(await shownLines(page)).toEqual(MINE);
    expect(saves).toBe(0);
    answer();
    await expectEditable(page);
    const shows = arrives ? THEIRS : MINE;
    await expect.poll(() => shownLines(page)).toEqual(shows);
    await typeAtEnd(page, ' and on');
    expect(await shownLines(page)).toEqual([shows[0], `${shows[1]} and on`]);
    if (arrives) await expect.poll(() => storedLines(request, shared)).toEqual([THEIRS[0], `${THEIRS[1]} and on`]);
    else await expect(page.getByText('Could not load the latest version.')).toBeVisible();
  });
}

test('links have changed the page too often today: it says so instead of "Saving…", the text stays, and the next change is sent', async ({ page, request }) => {
  const shared = await openEditLink(page, request);
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  let saves = 0;
  await page.route(SAVES, async (route) => {
    saves += 1;
    if (saves === 1) await route.fulfill({ status: 429, headers: { 'retry-after': '40000' }, json: { error: 'too many changes through this link; try again later' } });
    else await route.continue();
  });
  await typeAtEnd(page, ' A');
  await expect(status(page)).toHaveText('Could not save that change.');
  await page.waitForTimeout(3000);
  expect(saves).toBe(1);
  expect(await shownLines(page)).toEqual([TEXT[0], `${TEXT[1]} A`]);
  await page.keyboard.type('B');
  await expect.poll(() => storedLines(request, shared)).toEqual([TEXT[0], `${TEXT[1]} AB`]);
  await expect(status(page)).toHaveText('Saved');
});
