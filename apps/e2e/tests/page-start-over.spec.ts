import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  addRefused, authz, editedOver, expectEditable, expectLines, failRequests, line, Network, newSafePage, openAs, pageOfTwo, passTimeUntil, SAVES, saveOverRest,
  shownLines, stopTime, storedLines, TICKET, typeAtEnd, typeLine, type SafePage, untilOver,
} from './live-page.ts';

// "Start over": the server ends the live session of everybody on a page and the browsers get a new live document. It
// happens when someone saves the page over REST or through the API, restores an older version, or sends something that is
// refused. The new document must not take the place of words that are stored nowhere else.

const TEXT = ['Keep this text', 'And this line'];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);

/** The page's live sessions, with what goes wrong in them. `stopHearing`: what it sends now is lost on the way, without the
 *  browser noticing, until it connects again. `refuseLater`: every edit sent in a later session is refused. */
async function liveSessions(page: Page) {
  const sessions = { opened: 0, refused: 0, refuseLater: false, stopHearing: () => {} };
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    const server = ws.connectToServer();
    const refusing = sessions.refuseLater;
    let heard = true;
    sessions.opened += 1;
    sessions.stopHearing = () => (heard = false);
    ws.onMessage((message) => {
      if (!heard) return;
      // The first two numbers of a message: 0 is the document, and 2 an edit of it.
      const edit = typeof message !== 'string' && message[0] === 0 && message[1] === 2;
      if (!refusing || !edit) return server.send(message);
      heard = false;
      sessions.refused += 1;
      ws.send(JSON.stringify({ type: 'reload', reason: 'invalid_document' }));
    });
  });
  return sessions;
}

for (const choice of ['Keep mine', 'Load their version']) {
  test(`someone saves the page over REST without the words just typed live: they stay on that screen, and the person chooses (${choice})`, async ({ page, browser, request }) => {
    const { plan, owner, other: bob } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Bob Editor']);
    const context = await browser.newContext();
    const reader = await context.newPage();
    await Promise.all([openAs(page, bob, plan), openAs(reader, owner, plan)]);
    await expectEditable(page);
    await expectEditable(reader);
    await typeLine(page, 'Bob is still typing');
    await expect.poll(() => shownLines(reader)).toEqual([...TEXT, 'Bob is still typing']);
    await saveOverRest(request, plan, content([...TEXT, 'saved over REST']));

    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual([...TEXT, 'Bob is still typing']);
    // Nobody is asked who typed nothing.
    await expectLines(request, plan, [reader], [...TEXT, 'saved over REST']);
    await expect(reader.getByText(CONFLICT)).toHaveCount(0);

    await page.getByRole('button', { name: choice }).click();
    const chosen = [...TEXT, 'saved over REST', ...(choice === 'Keep mine' ? ['Bob is still typing'] : [])];
    await expectLines(request, plan, [page, reader], chosen);
    await untilOver(page, 'live');
    await typeLine(page, 'typed after the choice');
    await expectLines(request, plan, [page, reader], [...chosen, 'typed after the choice']);
    await context.close();
  });
}

// The page that REST reads then is an earlier state of the screen, as after words that never arrived.
for (const how of ['no live editing', 'live editing hangs'] as const) {
  test(`someone takes out over REST what was typed live, and live editing does not start again (${how}): it stays out, and the person chooses`, async ({ page, request }) => {
    const { plan, other: bob } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Bob Editor']);
    await page.clock.install();
    await openAs(page, bob, plan);
    await expectEditable(page);
    await typeLine(page, 'typed by Bob');
    await expect.poll(() => storedLines(request, plan)).toEqual([...TEXT, 'typed by Bob']);
    if (how === 'no live editing') await failRequests(page, TICKET, 404);
    else await page.route(TICKET, () => {});
    await saveOverRest(request, plan, content(TEXT));
    await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
    expect(await shownLines(page)).toEqual([...TEXT, 'typed by Bob']);
    await page.clock.runFor(5_000);
    expect(await storedLines(request, plan)).toEqual(TEXT);
  });
}

for (const choice of ['Keep mine', 'Load their version']) {
  test(`the question stays open for a minute: the page is live again within 2 s of the answer, and nobody is asked twice (${choice})`, async ({ page, browser, request }) => {
    test.setTimeout(60_000);
    const { plan, owner, other: bob } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Bob Editor']);
    const context = await browser.newContext();
    const reader = await context.newPage();
    let tries = 0;
    page.on('websocket', () => (tries += 1));
    await page.clock.install();
    await Promise.all([openAs(page, bob, plan), openAs(reader, owner, plan)]);
    await untilOver(page, 'live');
    await untilOver(reader, 'live');
    await typeLine(page, 'Bob is still typing');
    await expect.poll(() => shownLines(reader)).toEqual([...TEXT, 'Bob is still typing']);
    await saveOverRest(request, plan, content([...TEXT, 'saved over REST']));
    await expect(page.getByText(CONFLICT)).toBeVisible();

    // The page tries to go live all the time, and is turned away. Until just after a try: a long pause has begun.
    const passUntil = await stopTime(page);
    for (let second = 0; second < 60; second += 1) {
      await page.clock.runFor(1_000);
      await page.waitForTimeout(30);
    }
    const before = tries;
    await passUntil(async () => tries > before);
    await page.waitForTimeout(300);

    await page.getByRole('button', { name: choice }).click();
    const chosen = [...TEXT, 'saved over REST', ...(choice === 'Keep mine' ? ['Bob is still typing'] : [])];
    await expectLines(request, plan, [page, reader], chosen);
    await untilOver(reader, 'live');
    await typeLine(reader, 'Olive goes on');
    expect(await passUntil(async () => (await editedOver(page)) === 'live')).toBeLessThanOrEqual(2_000);
    await page.clock.resume();
    await expect.poll(() => shownLines(page)).toEqual([...chosen, 'Olive goes on']);
    await typeLine(page, 'and Bob too');
    await expectLines(request, plan, [page, reader], [...chosen, 'Olive goes on', 'and Bob too']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await expect(reader.getByText(CONFLICT)).toHaveCount(0);
    await context.close();
  });
}

test("someone else's edit is refused: words that the server has stay without a question", async ({ page, browser, request }) => {
  const { plan, owner, other: bob } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Bob Editor']);
  const context = await browser.newContext();
  const other = await context.newPage();
  await other.clock.install();
  await Promise.all([openAs(page, bob, plan), openAs(other, owner, plan)]);
  await expectEditable(page);
  await expectEditable(other);
  const net = page.waitForEvent('websocket');
  await typeLine(page, 'typed by Bob');
  await expect.poll(() => shownLines(other)).toEqual([...TEXT, 'typed by Bob']);
  await addRefused(other, 'on a new line', 'refused');
  await net;
  await expectEditable(page);
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
  expect((await shownLines(page)).slice(0, 3)).toEqual([...TEXT, 'typed by Bob']);
  // The owner's page is saved over REST from now on. Bob would have to start over for that, so it waits up to half a minute.
  await passTimeUntil(other, async () => (await storedLines(request, plan)).includes('refused'));
  await expectLines(request, plan, [page], [...TEXT, 'typed by Bob', 'refused']);
  await context.close();
});

test.describe("someone else's edit is refused while words are on their way", () => {
  /** Bob on `page` has typed words that the server never got, at the moment that an edit of the owner is refused. */
  async function wordsOnTheirWay(
    page: Page,
    browser: Browser,
    request: APIRequestContext,
    atThatMoment: (plan: SafePage, sessions: Awaited<ReturnType<typeof liveSessions>>) => Promise<void> | void = () => {},
  ) {
    const { plan, owner, other: bob } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Bob Editor']);
    const context = await browser.newContext();
    const other = await context.newPage();
    const sessions = await liveSessions(page);
    await Promise.all([openAs(page, bob, plan), openAs(other, owner, plan)]);
    await expectEditable(page);
    await expectEditable(other);
    // The owner goes on over REST after the refusal. Not in this test: that is somebody else's save.
    await other.route(SAVES, (route) => route.abort());
    await typeLine(page, 'typed by Bob');
    await expect.poll(() => shownLines(other)).toEqual([...TEXT, 'typed by Bob']);
    sessions.stopHearing();
    await typeAtEnd(page, ' and more');
    await atThatMoment(plan, sessions);
    await addRefused(other, 'on a new line', 'refused');
    await expect.poll(() => sessions.opened).toBeGreaterThan(1);
    await context.close();
    return { plan, sessions, words: [...TEXT, 'typed by Bob and more'] };
  }

  test('they are put back and stored, once and without a question', async ({ page, browser, request }) => {
    const { plan, words } = await wordsOnTheirWay(page, browser, request);
    await expectEditable(page);
    await expectLines(request, plan, [page], words);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await typeLine(page, 'typed later');
    await expectLines(request, plan, [page], [...words, 'typed later']);
  });

  for (const choice of ['Keep mine', 'Load their version']) {
    test(`they are refused as well: put back once, never again, and the person chooses (${choice})`, async ({ page, browser, request }) => {
      const { plan, sessions, words } = await wordsOnTheirWay(page, browser, request, (_plan, live) => {
        live.refuseLater = true;
      });
      await expect(page.getByText(CONFLICT)).toBeVisible();
      expect(await shownLines(page)).toEqual(words);
      await page.getByRole('button', { name: choice }).click();
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      await expectLines(request, plan, [page], choice === 'Keep mine' ? words : [...TEXT, 'typed by Bob']);
      expect(sessions.refused).toBe(1);
    });
  }

  test('and the page is locked: they stay on the screen', async ({ page, browser, request }) => {
    const { words } = await wordsOnTheirWay(page, browser, request, async (plan) => {
      const locked = await request.patch(`/api/pages/${plan.id}`, { headers: authz(plan.owner), data: { locked: true } });
      expect(locked.ok(), await locked.text()).toBeTruthy();
    });
    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual(words);
  });
});

// The server saved the page but not its live state, so the next session gets a new document of the same text. A save of that
// same text from outside looks the same to the browser.
test.describe('the page gets a new live document of the same text', () => {
  async function startOver(page: Page, request: APIRequestContext, onTheirWay: string) {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const sessions = await liveSessions(page);
    await openAs(page, owner, plan);
    await expectEditable(page);
    await typeLine(page, 'typed and stored');
    const stored = [...TEXT, 'typed and stored'];
    await expect.poll(() => storedLines(request, plan)).toEqual(stored);
    if (onTheirWay) {
      sessions.stopHearing();
      await typeAtEnd(page, onTheirWay);
    }
    await saveOverRest(request, plan, content(stored));
    await expect.poll(() => sessions.opened).toBeGreaterThan(1);
    return { plan, stored };
  }

  test('nothing was on its way: nobody is asked, and typing goes on', async ({ page, request }) => {
    const { plan, stored } = await startOver(page, request, '');
    await expectEditable(page);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await typeLine(page, 'typed later');
    await expectLines(request, plan, [page], [...stored, 'typed later']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  for (const choice of ['Keep mine', 'Load their version']) {
    test(`words were on their way: they stay on the screen, and the person chooses (${choice})`, async ({ page, request }) => {
      const { plan, stored } = await startOver(page, request, ' and more');
      await expect(page.getByText(CONFLICT)).toBeVisible();
      const words = [...TEXT, 'typed and stored and more'];
      expect(await shownLines(page)).toEqual(words);
      expect(await storedLines(request, plan)).toEqual(stored);
      await page.getByRole('button', { name: choice }).click();
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      const chosen = choice === 'Keep mine' ? words : stored;
      await expectLines(request, plan, [page], chosen);
      await untilOver(page, 'live');
      await typeLine(page, 'typed later');
      await expectLines(request, plan, [page], [...chosen, 'typed later']);
    });
  }
});

// The restored version is the newest one: an edit of a moment ago, which words that are saved now are joined to.
const LATE = 'only get to the server afterwards';
const DURING = 'get to the server at that moment';
for (const [words, choice, slow] of [
  [LATE, 'Keep mine', false], [LATE, 'Load their version', false], [LATE, 'Load their version', true],
  [DURING, 'Keep mine', false], [DURING, 'Load their version', false],
] as const) {
  test(`an older version is restored, and words typed live ${words}: the person chooses (${choice}${slow ? ', and the old connection is slow to end' : ''})`, async ({ page, request }) => {
    const net = await Network.on(page);
    // The browser hears late that a connection it closed has ended. Until then nothing says that it was lost.
    if (slow) {
      await page.addInitScript(() => {
        const listen = WebSocket.prototype.addEventListener;
        WebSocket.prototype.addEventListener = function (this: WebSocket, type: string, listener: (event: Event) => void) {
          listen.call(this, type, type === 'close' ? (event) => setTimeout(() => listener.call(this, event), 2_000) : listener);
        };
      });
    }
    const { plan, owner, other: bob } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Bob Editor']);
    const listed = await request.get(`/api/pages/${plan.id}/versions`, { headers: authz(owner) });
    const { items } = (await listed.json()) as { items: Array<{ id: string }> };
    await openAs(page, bob, plan);
    const held = (net.held = []);
    await typeLine(page, 'typed by Bob');
    await expect.poll(() => held.length).toBeGreaterThan(0);
    const restore = request.post(`/api/pages/${plan.id}/versions/${items.at(-1)!.id}/restore`, { headers: authz(owner) });
    if (words === DURING) net.letGo();
    const restored = await restore;
    expect(restored.ok(), await restored.text()).toBeTruthy();
    net.letGo();
    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual([...TEXT, 'typed by Bob']);
    // The restored page is an earlier state of the screen. It is not undone without being asked.
    expect(await storedLines(request, plan)).toEqual(TEXT);
    await page.getByRole('button', { name: choice }).click();
    await expectLines(request, plan, [page], choice === 'Keep mine' ? [...TEXT, 'typed by Bob'] : TEXT);
  });
}
