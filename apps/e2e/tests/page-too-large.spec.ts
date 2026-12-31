import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { MAX_UPDATE_BYTES, MAX_YDOC_BYTES } from '../../../packages/shared/src/live-limits.ts';
import { expect, test } from './fixtures.ts';
import {
  authz, bodyOf, editedOver, expectEditable, expectFrozen, failRequests, insertAtEnd, insertOneByOne, line, Network, openAs, pageOfTwo, passTimeUntil, putCaret, removeLines,
  type SafePage, SAVES, saveStatus, shownLines, storedLines, typeLine, untilOver,
} from './live-page.ts';

// While live editing is away, REST keeps the page. It takes 8 MB, as live editing does, but the live server takes only 4 MiB
// in one message. It hangs up on a browser that sends more at once, every time again, and takes no more edits of anybody on
// a page that is over. So what REST has not stored and is too large for live editing stays with REST: not saved, and it says
// so, and the person can still type. The editor refuses a single paste of that size (paste-refused.spec.ts), so here it is
// put in piece by piece.

const TEXT = ['Keep this text', 'And this line'];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);
/** Lines of 50,000 characters, or `length`, which start with `name`. */
const lines = (name: string, bytes: number, length = 50_000) =>
  Array.from({ length: bytes / length }, (_, i) => `${name} ${i} `.padEnd(length, 'lorem-ipsum-'));
/** As much as the live server takes in one message, or nearly. */
const LARGE = 4_100_000;
// The first part of the page is as large as what is pasted, so its message shows what the paste alone would be.
const FIRST = lines('page 1', LARGE);
const SECOND = lines('page 2', 300_000);

/**
 * The lines in the database, for `expectLines` below. The page is asked for as a whole only when it has another version than
 * the last time: over a slow line that takes seconds.
 */
async function storedPage(request: APIRequestContext, plan: SafePage): Promise<(request: APIRequestContext) => Promise<string[]>> {
  const headers = authz(plan.owner);
  const [{ id }] = (await (await request.get(`/api/pages/${plan.id}/blocks`, { headers })).json()) as Array<{ id: string }>;
  let last: { version: number; lines: string[] } | undefined;
  return async (request) => {
    const answer = await request.get(`/api/blocks/${id}/version`, { headers });
    expect(answer.ok(), await answer.text()).toBeTruthy();
    const { version } = (await answer.json()) as { version: number };
    if (last?.version !== version) last = { version, lines: await storedLines(request, plan) };
    return last.lines;
  };
}

/** Exactly these lines, in this order: nothing lost and nothing twice, on every screen. */
async function expectShown(screens: Page[], lines: string[]): Promise<void> {
  for (const screen of screens) await expect.poll(() => shownLines(screen), { message: 'on the screen' }).toEqual(lines);
}

/** The same on every screen and in the database. The server waits 3 s after an edit before it writes there. */
async function expectLines(stored: () => Promise<string[]>, screens: Page[], lines: string[]): Promise<void> {
  await expectShown(screens, lines);
  await expect.poll(stored, { message: 'in the database', timeout: 10_000 }).toEqual(lines);
  for (const screen of screens) expect(await shownLines(screen), 'still on the screen once it is stored').toEqual(lines);
}

/** Ann, whose connection the test can cut, and Bob have a page with this text on the screen, both live. */
async function bothLive(browser: Browser, request: APIRequestContext, text: readonly string[]) {
  const { plan, owner: ann, other: bob } = await pageOfTwo(request, content(TEXT), ['Ann Owner', 'Bob Editor']);
  const contexts = [await browser.newContext(), await browser.newContext()];
  const [page, theirs] = await Promise.all(contexts.map((context) => context.newPage()));
  await page.clock.install();
  const net = await Network.on(page);
  await Promise.all([openAs(page, ann, plan), openAs(theirs, bob, plan)]);
  await expectEditable(page);
  await untilOver(theirs, 'live');
  const stored = await storedPage(request, plan);
  if (text.length > TEXT.length) {
    // The live server does not take all of it in one message.
    for (const part of [FIRST, SECOND]) {
      const sent = net.edits;
      await insertAtEnd(page, content(part));
      await expect.poll(() => net.edits).toBeGreaterThan(sent);
    }
    // Bob's screen has it from the server, so the server has it.
    await expect.poll(async () => (await shownLines(theirs)).length, { timeout: 15_000 }).toBe(text.length);
    // What is pasted then is refused because of the page it goes into, and for nothing else.
    const [paste, ...rest] = net.sizes;
    const whole = rest.reduce((sum, size) => sum + size, paste);
    expect(paste, 'the paste alone is taken').toBeLessThan(MAX_UPDATE_BYTES);
    expect(whole, 'the page alone is taken').toBeLessThan(MAX_YDOC_BYTES);
    expect(whole + paste, 'both together are too large').toBeGreaterThan(MAX_YDOC_BYTES);
    await expectLines(() => stored(request), [], [...text]);
  }
  const close = () => Promise.all(contexts.map((context) => context.close()));
  return { page, net, theirs, stored, close };
}
type BothLive = Awaited<ReturnType<typeof bothLive>>;

/** Ann loses live editing and goes on over REST. Bob stays live. */
async function annOverRest(both: BothLive, text: readonly string[]): Promise<BothLive> {
  const { page, net } = both;
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.clock.runFor(6_000);
  await untilOver(page, 'REST');
  expect((await shownLines(page)).length).toBe(text.length);
  return both;
}

/**
 * A test on a page of its own that Ann has over REST and Bob live. To open it on two screens, and to type a large page and
 * get it to the server and to Bob, takes a good part of the time of a test over a slow line. So that is done before the
 * test, in the time of a hook.
 */
function testOverRest(title: string, text: readonly string[], run: (both: Omit<BothLive, 'stored'> & { stored: () => Promise<string[]> }) => Promise<void>): void {
  test.describe(() => {
    let both: BothLive;
    test.beforeAll(async ({ browser, request }) => {
      both = await annOverRest(await bothLive(browser, request, text), text);
    });
    test(title, async ({ request }) => {
      await run({ ...both, stored: () => both.stored(request) });
      await both.close();
    });
  });
}

/** Whether a save goes out again and again that failed, or that was refused for what it contains. */
const FAILS = { status: 503, says: 'Saving paused, retrying', repeated: true };
const REFUSED = { status: 400, says: 'Could not save that change.', repeated: false };

/**
 * From REST back to live editing. The test moves the time on until the page tries; from then on it goes by itself, because
 * the page gives a live document only some seconds to arrive, and this one is large. What REST has stored meanwhile gives
 * Bob a new live document as well.
 */
async function liveAgain(page: Page, theirs: Page): Promise<void> {
  await passTimeUntil(page, async () => (await editedOver(page)) !== 'REST');
  for (const screen of [page, theirs]) await untilOver(screen, 'live');
}

/** Too much for live editing, in two parts that the editor takes: it measures the first, and not the short lines after it. */
const pastedParts = (first: number, then: number) => [lines('pasted', first), lines('pasted', then, 9_000)];

/** What was pasted is not saved, live editing is back, and the page has tried to go live with it. */
async function paste(page: Page, net: Network, [first, then]: string[][], save: typeof FAILS) {
  if (save === FAILS) await failRequests(page, SAVES, save.status, ['PATCH', 'POST']);
  let saves = 0;
  page.on('request', (sent) => void (saves += Number(SAVES.test(sent.url()) && sent.method() !== 'GET')));
  // Bob is live, and would have to start over for a save. So the first ones are answered with 412, and the page waits for live
  // editing, half a minute at most. The one that goes out after that counts, and whether another one follows.
  const waits = 412;
  let answer = { status: waits, after: 0 };
  page.on('response', (response) => {
    if (answer.status === waits && SAVES.test(response.url()) && response.request().method() !== 'GET') answer = { status: response.status(), after: saves };
  });
  const now = () => page.evaluate(() => Date.now());
  const pastedAt = await now();
  await insertAtEnd(page, content(first));
  await insertOneByOne(page, content(then));
  await passTimeUntil(page, async () => answer.status !== waits);
  expect(answer.status).toBe(save.status);
  expect((await now()) - pastedAt, 'half a minute, and the time that the page itself takes').toBeLessThan(45_000);
  const [opened, edits] = [net.opened, net.edits];
  const frozen = await bodyOf(page).evaluateHandle((body) => {
    const seen = { times: 0 };
    new MutationObserver(() => {
      if (body.getAttribute('contenteditable') === 'false') seen.times += 1;
    }).observe(body, { attributeFilter: ['contenteditable'] });
    return seen;
  });
  net.restore();
  await passTimeUntil(page, () => frozen.evaluate((seen) => seen.times > 0));
  await untilOver(page, 'REST');
  // The first attempt takes two sessions: one to hand over, and one for the live document.
  await passTimeUntil(page, async () => net.opened >= opened + 4);
  expect(await frozen.evaluate((seen) => seen.times), 'the page knows from the first attempt that it is too much').toBe(1);
  await expectEditable(page);
  await expect(saveStatus(page)).toHaveText(save.says);
  expect(saves > answer.after, `sent ${saves - answer.after} times more`).toBe(save.repeated);
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
  expect(net.edits, 'nothing of it goes out').toBe(edits);
}

for (const [what, text, parts, save] of [
  ['more than 4 MiB, and REST fails', TEXT, pastedParts(4_000_000, 306_000), FAILS],
  ['a page that gets over 8 MB', [...TEXT, ...FIRST, ...SECOND], pastedParts(LARGE - 252_000, 252_000), REFUSED],
] as const) {
  const pasted = parts.flat();
  // Once the paste is gone, the page is edited as any other. To see its last line stored takes 3 s and one more trip of the
  // whole page, so that is asked of the small one, and of the large one that both have the line.
  const expectLast = (stored: () => Promise<string[]>, screens: Page[], lines: string[]) =>
    text === TEXT ? expectLines(stored, screens, lines) : expectShown(screens, lines);
  test.describe(`pasted while live editing is away: ${what}`, () => {
    testOverRest('what somebody else types is stored, and the page is live again once the paste is gone', text, async ({ page, net, theirs, stored }) => {
      await paste(page, net, parts, save);
      await typeLine(theirs, 'by Bob');
      await expectLines(stored, [theirs], [...text, 'by Bob']);
      // Every half a minute the page looks for what others have stored, and takes it in: their line, with the paste below it. Not
      // while a save is under way, and with REST failing one nearly always is. So there it may have come by now, or not yet.
      if (save === REFUSED) await passTimeUntil(page, async () => (await shownLines(page)).includes('by Bob'));
      const shown = await shownLines(page);
      expect(shown).toEqual([...text, ...(shown.includes('by Bob') ? ['by Bob'] : []), ...pasted]);
      await removeLines(page, 'pasted');
      await liveAgain(page, theirs);
      await typeLine(page, 'by Ann');
      await expectLast(stored, [page, theirs], [...text, 'by Bob', 'by Ann']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });

    testOverRest('what is typed meanwhile is stored as soon as the paste is gone', text, async ({ page, net, theirs, stored }) => {
      await paste(page, net, parts, save);
      await typeLine(page, 'typed meanwhile');
      expect(await shownLines(page)).toEqual([...text, ...pasted, 'typed meanwhile']);
      expect(await stored()).toEqual(text);
      await removeLines(page, 'pasted');
      await liveAgain(page, theirs);
      await expectLines(stored, [page, theirs], [...text, 'typed meanwhile']);
      await typeLine(page, 'typed later');
      await expectLast(stored, [page, theirs], [...text, 'typed meanwhile', 'typed later']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  });
}

testOverRest('pasted while live editing is away, more than 4 MiB in two parts: stored over REST, and nobody has to choose', TEXT, async ({ page, net, theirs, stored }) => {
  // Each part alone fits into one message to the live server, both together do not.
  const parts = [lines('pasted', 2_200_000), lines('pasted too', 2_200_000)];
  const pasted = parts.flat();
  for (const part of parts) await insertAtEnd(page, content(part));
  await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saved');
  expect(await stored()).toEqual([...TEXT, ...pasted]);
  net.restore();
  await liveAgain(page, theirs);
  await expectShown([page, theirs], [...TEXT, ...pasted]);
  await typeLine(theirs, 'by Bob');
  await expectShown([page, theirs], [...TEXT, ...pasted, 'by Bob']);
  await typeLine(page, 'by Ann');
  await expectLines(stored, [page, theirs], [...TEXT, ...pasted, 'by Bob', 'by Ann']);
  for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
});

testOverRest('pasted while live editing is away, almost 4 MiB, and REST fails: stored once live editing is back', TEXT, async ({ page, net, theirs, stored }) => {
  const pasted = lines('pasted', LARGE);
  await failRequests(page, SAVES, 503, ['PATCH', 'POST']);
  await insertAtEnd(page, content(pasted));
  net.restore();
  await liveAgain(page, theirs);
  await expectLines(stored, [page, theirs], [...TEXT, ...pasted]);
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
});

test.describe('somebody else changes the same line while a paste that is too large waits, and REST fails: the person chooses', () => {
  const parts = pastedParts(4_000_000, 306_000);
  const pasted = parts.flat();

  async function typeInLastLine(page: Page, words: string) {
    await putCaret(page, TEXT[1], 'end');
    await page.keyboard.type(words);
  }

  /** The question comes, and is answered. */
  async function choose(page: Page, answer: 'Keep mine' | 'Load their version') {
    await passTimeUntil(page, async () => {
      // As when the person comes back from another tab: the page looks at once whether it has changed.
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      return page.getByText(CONFLICT).isVisible();
    });
    await page.getByRole('button', { name: answer }).click();
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  }

  testOverRest('5 MB more, and they load that version: the page is live again, and what they type is stored', TEXT, async ({ page, net, theirs, stored }) => {
    await paste(page, net, parts, FAILS);
    await typeInLastLine(page, ' by Ann');
    await typeInLastLine(theirs, ' by Bob');
    const text = [TEXT[0], `${TEXT[1]} by Bob`];
    const [some, more] = [lines('theirs', 2_500_000), lines('more of theirs', 2_500_000)];
    for (const part of [some, more]) await insertAtEnd(theirs, content(part));
    await expectLines(stored, [theirs], [...text, ...some, ...more]);
    // While the page goes live again nothing can be typed, so that waits for the line.
    await net.drop('no live editing');
    await choose(page, 'Load their version');
    await typeLine(page, 'typed at once');
    net.restore();
    await liveAgain(page, theirs);
    await expectLines(stored, [page, theirs], [...text, ...some, ...more, 'typed at once']);
  });

  testOverRest('a line less, and they keep their own: it waits as before, and is stored once the paste is gone', TEXT, async ({ page, net, theirs, stored }) => {
    await paste(page, net, parts, FAILS);
    await typeInLastLine(page, ' by Ann');
    const text = [TEXT[0], `${TEXT[1]} by Ann`];
    await removeLines(theirs, TEXT[1]);
    await expectLines(stored, [theirs], [TEXT[0]]);
    await choose(page, 'Keep mine');
    const opened = net.opened;
    await passTimeUntil(page, async () => net.opened >= opened + 2);
    await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
    expect(await shownLines(page)).toEqual([...text, ...pasted]);
    await removeLines(page, 'pasted');
    await liveAgain(page, theirs);
    // Whoever deleted the line is asked in turn when an ordinary save was quicker than live editing.
    await expectLines(stored, [page], text);
  });
});
