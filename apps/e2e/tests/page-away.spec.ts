import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { expireStoredAccess, newUser } from '../helpers.ts';
import {
  addRefused, authz, backLive, bodyOf, clickInSidebar, expectEditable, expectFrozen, expectLines, failRequests, holdRequest, insertAtEnd, line, memberOf, Network, newSafePage, openAs, pageOfTwo,
  passTimeUntil, putCaret, READS, removeLines, savedAs, saveOverRest, SAVES, saveStatus, shownLines, stopTime, storedLines, TICKET, typeAtEnd, typeLine,
} from './live-page.ts';

// One person's connection is lost for a while and others go on. What they did meanwhile must be neither undone nor
// overwritten when that person is back, and nobody is asked who has nothing to decide.

const TEXT = ['Keep this text', 'And this line'];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);

/** Ann on `page`, whose clock and network the test controls, and Bob on a screen of his own, both live. */
async function annAndBob(page: Page, browser: Browser, request: APIRequestContext, blocks: ReturnType<typeof content> | null = content(TEXT)) {
  const { plan, owner: ann, other: bob } = await pageOfTwo(request, blocks, ['Ann Owner', 'Bob Editor']);
  const context = await browser.newContext();
  const theirs = await context.newPage();
  await page.clock.install();
  const net = await Network.on(page);
  const theirNet = await Network.on(theirs);
  await Promise.all([openAs(page, ann, plan), openAs(theirs, bob, plan)]);
  await expectEditable(page);
  await expectEditable(theirs);
  return { plan, theirs, net, theirNet, context };
}

/** A line typed in full on `page`, and stored. */
async function typeStored(page: Page, text: string): Promise<void> {
  await typeLine(page, text);
  await page.clock.runFor(1000);
}

async function deleteLine(page: Page, text: string): Promise<void> {
  await putCaret(page, text, 'end');
  for (let i = 0; i <= text.length; i++) await page.keyboard.press('Backspace');
}

/** `net` loses live editing only, and the browser has read the page as it was then. */
async function dropLive(page: Page, net: Network): Promise<void> {
  const read = page.waitForResponse((response) => READS.test(new URL(response.url()).pathname));
  await net.drop('no live editing');
  await read;
}

for (const seconds of [1, 3, 4.5, 4.9, 5.1, 7.5, 10, 30]) {
  test(`away for ${seconds} s while someone deletes a line typed here before: it stays deleted`, async ({ page, browser, request }) => {
    const { plan, theirs, net, context } = await annAndBob(page, browser, request);
    await typeStored(page, 'Ann wrote this');
    await expectLines(request, plan, [page, theirs], [...TEXT, 'Ann wrote this']);

    await net.drop();
    await deleteLine(theirs, 'Ann wrote this');
    await expectLines(request, plan, [theirs], TEXT);
    await page.clock.runFor(seconds * 1000);
    expect(await shownLines(page)).toEqual([...TEXT, 'Ann wrote this']);
    net.restore();
    await backLive(page);
    await expect.poll(() => shownLines(page)).toEqual(TEXT);
    await typeStored(page, 'Ann is back');
    await expectLines(request, plan, [page, theirs], [...TEXT, 'Ann is back']);
    for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
    await context.close();
  });

  for (const typed of seconds === 7.5 ? ['nothing', 'a line', 'a line, with words on their way'] : ['a line', 'a line, with words on their way']) {
    test(`away for ${seconds} s while someone goes on typing (typed here: ${typed}): nobody loses a word`, async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      let saves = 0;
      page.on('request', (sent) => {
        if (SAVES.test(sent.url()) && sent.method() !== 'GET') saves += 1;
      });
      let above = TEXT;
      if (typed !== 'nothing') {
        await typeStored(page, 'Ann wrote this');
        above = [...TEXT, 'Ann wrote this'];
      }
      await expectLines(request, plan, [page, theirs], above);

      // Bob never stops for the 3 s after which the server writes the page: the stored one stays behind his screen.
      await typeLine(theirs, 'one');
      await expect.poll(() => shownLines(page)).toEqual([...above, 'one']);
      if (typed === 'a line, with words on their way') {
        await putCaret(page, 'Ann wrote this', 'end');
        await page.keyboard.type(' and this');
        above = [...TEXT, 'Ann wrote this and this'];
      }
      await net.drop();
      await theirs.keyboard.type(' two');
      await page.clock.runFor(seconds * 1000);
      await theirs.keyboard.type(' three');
      net.restore();
      await passTimeUntil(page, async () => {
        await theirs.keyboard.type('.');
        return (await shownLines(page)).at(-1)!.startsWith('one two three');
      });
      await backLive(page);
      const last = (await shownLines(theirs)).at(-1)!;
      expect(last).toMatch(/^one two three\.+$/);
      await expectLines(request, plan, [page, theirs], [...above, last]);
      expect(saves, 'live editing brought both together').toBe(0);
      for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
      await context.close();
    });
  }
}

test('two tabs of one person, one of them away for 7.5 s, typing in both: no question, and every word once', async ({ page, context, request }) => {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, content(TEXT));
  await page.clock.install();
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await expectEditable(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await expectEditable(second);
  await typeStored(page, 'first tab');
  // Typed before it is there, the second line would be typed at the same place at once, and could end up above it.
  await expect.poll(() => shownLines(second)).toEqual([...TEXT, 'first tab']);
  await typeLine(second, 'second tab');
  await expectLines(request, plan, [page, second], [...TEXT, 'first tab', 'second tab']);

  await putCaret(page, 'first tab', 'end');
  await page.keyboard.type(' and on');
  await net.drop();
  await typeAtEnd(second, ' as well');
  await page.clock.runFor(7_500);
  await second.keyboard.type(' and more');
  net.restore();
  await backLive(page);
  await expectLines(request, plan, [page, second], [...TEXT, 'first tab and on', 'second tab as well and more']);
  for (const screen of [page, second]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
});

for (const seconds of [2, 7.5]) {
  for (const choice of ['Keep mine', 'Load their version']) {
    test(`away for ${seconds} s with words on their way while the page is saved from outside: the person chooses (${choice})`, async ({ page, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      await expectEditable(page);
      await typeStored(page, 'Ann wrote this');
      await expectLines(request, plan, [page], [...TEXT, 'Ann wrote this']);

      await typeAtEnd(page, ' and this');
      await net.drop();
      const theirs = [...TEXT, 'saved from outside'];
      await saveOverRest(request, plan, content(theirs));
      await page.clock.runFor(seconds * 1000);
      net.restore();
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      const mine = await shownLines(page);
      expect(mine).toEqual([...TEXT, 'Ann wrote this and this']);
      // Time goes on without an answer: nothing is saved, and no live document takes the place of the text.
      await page.clock.runFor(35_000);
      expect(await shownLines(page)).toEqual(mine);
      expect(await storedLines(request, plan)).toEqual(theirs);
      await page.getByRole('button', { name: choice }).click();
      // The line of the others is new, and nobody else changed it.
      const chosen = choice === 'Keep mine' ? [...theirs, 'Ann wrote this and this'] : theirs;
      await expectLines(request, plan, [page], chosen);
      await backLive(page);
      await expectLines(request, plan, [page], chosen);
    });
  }
}

for (const seconds of [3, 7, 15]) {
  test(`alone on the page, away for ${seconds} s while typing: every word is stored and there is no question`, async ({ page, request }) => {
    const ann = await newUser(request, 'Ann Owner');
    const plan = await newSafePage(request, ann, content(TEXT));
    await page.clock.install();
    const net = await Network.on(page);
    await openAs(page, ann, plan);
    await expectEditable(page);
    await typeStored(page, 'stored before');
    await expectLines(request, plan, [page], [...TEXT, 'stored before']);
    await typeAtEnd(page, ' and typed');
    await net.drop();
    await page.keyboard.type(' as it went'); // the page is frozen by now: these words wait, see type-ahead.spec.ts
    const last = 'stored before and typed as it went';
    const typedBefore = /^stored before and typed/;
    expect((await shownLines(page)).at(-1)).toMatch(typedBefore);
    await page.clock.runFor(seconds * 1000);
    expect((await shownLines(page)).at(-1)).toMatch(typedBefore);
    net.restore();
    await backLive(page);
    await expectLines(request, plan, [page], [...TEXT, last]);
    await typeAtEnd(page, ', typed later');
    await page.clock.runFor(1000);
    await expectLines(request, plan, [page], [...TEXT, `${last}, typed later`]);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });
}

for (const seconds of [4.9, 5.1]) {
  test(`live editing and REST are both ready after ${seconds} s: one of them takes the page, and every word is there once`, async ({ page, browser, request }) => {
    const { plan, theirs, net, context } = await annAndBob(page, browser, request);
    let saves = 0;
    page.on('request', (sent) => {
      if (SAVES.test(sent.url()) && sent.method() !== 'GET') saves += 1;
    });
    await typeStored(page, 'Ann wrote this');
    await expectLines(request, plan, [page, theirs], [...TEXT, 'Ann wrote this']);
    // The way back to live editing is open at once, but its first answer takes `seconds`. REST may read the page after 5 s.
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    await page.route(TICKET, async (route) => {
      await answered;
      await route.fallback();
    });
    await typeAtEnd(page, ' and this');
    await net.drop();
    net.restore();
    await typeLine(theirs, 'Bob as well');
    await page.clock.runFor(seconds * 1000);
    answer();
    await backLive(page);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await expect.poll(async () => (await shownLines(theirs)).sort()).toEqual([...TEXT, 'Ann wrote this and this', 'Bob as well'].sort());
    const shown = await shownLines(theirs);
    await expectLines(request, plan, [page, theirs], shown);
    expect(saves).toBe(0);
    await context.close();
  });
}

// The server stores live edits up to 3 s after it took them. Somebody who leaves live editing before that reads the page
// over REST, and must find those words in it: they are nobody else's.
for (const how of ['refused', 'live editing blocked'] as const) {
  test.describe(`out of live editing (${how}) right after the server took the last words`, () => {
    /** Ann's last line has been taken; then she is out, and types on over REST. */
    async function leave(page: Page, net: Network): Promise<string[]> {
      await expectEditable(page);
      const before = net.edits;
      await insertAtEnd(page, content(['the last words']));
      await expect.poll(() => net.edits).toBeGreaterThan(before);
      if (how === 'refused') {
        await addRefused(page, 'on a new line', 'typed over REST');
      } else {
        await net.drop('no live editing');
        await expectFrozen(page);
        await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
        await typeLine(page, 'typed over REST');
      }
      return ['the last words', 'typed over REST'];
    }

    test('alone: stored, without a question', async ({ page, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      const typed = await leave(page, net);
      await expectLines(request, plan, [page], [...TEXT, ...typed]);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });

    test('someone else typed before that, and it was on this screen: stored, without a question', async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      await typeLine(theirs, 'by Bob');
      await expect.poll(() => shownLines(page)).toContain('by Bob');
      const typed = await leave(page, net);
      // Bob would have to start over for a save, so it waits up to half a minute for live editing to come back.
      await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('typed over REST'));
      await expectLines(request, plan, [page, theirs], [...TEXT, 'by Bob', ...typed]);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      await expect(theirs.getByText(CONFLICT)).toHaveCount(0);
      await context.close();
    });

    test('someone else types after that, before the save arrives: every line stays, and nobody is asked', async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      let letThrough = () => {};
      const typedByBob = new Promise<void>((resolve) => (letThrough = resolve));
      let held = 0;
      await page.route(SAVES, async (route) => {
        if (route.request().method() !== 'PATCH') return route.fallback();
        held += 1;
        await typedByBob;
        return route.fallback();
      });
      const typed = await leave(page, net);
      await passTimeUntil(page, async () => held > 0);
      await typeLine(theirs, 'by Bob');
      await expect.poll(() => storedLines(request, plan)).toContain('by Bob');
      expect(await storedLines(request, plan)).toEqual([...TEXT, 'the last words', 'by Bob']);
      letThrough();
      await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('typed over REST'));
      const all = (await storedLines(request, plan)).slice(TEXT.length + 1);
      expect([...all].sort()).toEqual(['by Bob', typed[1]]);
      await expectLines(request, plan, [page, theirs], [...TEXT, 'the last words', ...all]);
      for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
      await context.close();
    });
  });
}

// REST takes a page of up to 8 MB, as live editing does. What happens to a save that REST refuses: large-page.spec.ts.
test.describe('a page of 2 MB', () => {
  const big = Array.from({ length: 40 }, (_, i) => `${i} ${'lorem ipsum '.repeat(4_200)}`.trim());

  async function bigPage(page: Page, request: APIRequestContext) {
    const ann = await newUser(request, 'Ann Owner');
    const plan = await newSafePage(request, ann, content(big.slice(0, 18)));
    await page.clock.install();
    const net = await Network.on(page);
    await openAs(page, ann, plan);
    await expectEditable(page);
    await insertAtEnd(page, content(big.slice(18)));
    await expectLines(request, plan, [page], big);
    return { plan, net };
  }

  test('the server is away for 7.5 s while typing: what was typed is stored', async ({ page, request }) => {
    const { plan, net } = await bigPage(page, request);
    await typeLine(page, 'typed as it went');
    const shown = await shownLines(page);
    await net.drop('restarting');
    await page.clock.runFor(7_500);
    net.restore();
    await backLive(page);
    await expectLines(request, plan, [page], shown);
    await typeAtEnd(page, ', and after');
    await expectLines(request, plan, [page], [...shown.slice(0, -1), `${shown.at(-1)}, and after`]);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('typed while live editing is away: it is stored over REST, and still there once live editing is back', async ({ page, request }) => {
    const { plan, net } = await bigPage(page, request);
    await net.drop('no live editing');
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await typeLine(page, 'typed meanwhile');
    await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saved');
    expect(await storedLines(request, plan)).toEqual([...big, 'typed meanwhile']);
    net.restore();
    await backLive(page);
    await expectLines(request, plan, [page], [...big, 'typed meanwhile']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });
});

test.describe('live editing does not come back, REST does', () => {
  for (const how of ['no live editing', 'live editing hangs'] as const) {
    test(`typing goes on 5 s after the drop, as soon as REST may take over (${how})`, async ({ page, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      await expectEditable(page);
      const passTime = await stopTime(page);
      await net.drop(how);
      await expectFrozen(page);
      expect(await passTime(async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true')).toBeLessThanOrEqual(5_500);
      await typeLine(page, 'typed over REST');
      await page.clock.runFor(1000);
      await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('nothing typed here is missing: the page as it is stored now, without a question', async ({ page, browser, request }) => {
    const { plan, theirs, net, context } = await annAndBob(page, browser, request);
    await typeStored(page, 'Ann wrote this');
    await expectLines(request, plan, [page, theirs], [...TEXT, 'Ann wrote this']);
    await net.drop('no live editing');
    await typeLine(theirs, 'Bob as well');
    const now = [...TEXT, 'Ann wrote this', 'Bob as well'];
    await expectLines(request, plan, [theirs], now);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await expectLines(request, plan, [page, theirs], now);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await context.close();
  });

  for (const choice of ['Keep mine', 'Load their version']) {
    test(`a line typed here is gone from the stored page: the person chooses (${choice})`, async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      await typeStored(page, 'Ann wrote this');
      const mine = [...TEXT, 'Ann wrote this'];
      await expectLines(request, plan, [page, theirs], mine);
      await dropLive(page, net);
      await deleteLine(theirs, 'Ann wrote this');
      await expectLines(request, plan, [theirs], TEXT);
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(mine);
      expect(await storedLines(request, plan), 'not undone unasked').toEqual(TEXT);
      await page.getByRole('button', { name: choice }).click();
      await expectLines(request, plan, [page], choice === 'Keep mine' ? mine : TEXT);
      await context.close();
    });
  }
});

// A line typed here is missing from the stored page. Did it never arrive, or did somebody delete it? It never arrived when
// the page is as it was stored when the connection was lost, or when this person wrote it last: then the line is stored
// without a question, whoever else is on the page.
test.describe('live editing drops for good with a line on its way', () => {
  /** The connection is lost at `edit`, which the server never gets. */
  async function loseEdit(page: Page, net: Network, edit: () => Promise<void>, as: 'no live editing' | 'offline' = 'no live editing') {
    await expectEditable(page);
    const read = as === 'offline' ? null : page.waitForResponse((response) => READS.test(new URL(response.url()).pathname));
    net.dropAtNextEdit = as;
    await edit();
    await expect.poll(() => net.dropAtNextEdit).toBeNull();
    await expectFrozen(page);
    await read;
  }
  /** From here on only the test moves the clock of `page`. */
  async function loseLine(page: Page, net: Network, as?: 'no live editing' | 'offline') {
    await loseEdit(page, net, () => insertAtEnd(page, content(['the lost line'])), as);
    return stopTime(page);
  }
  const typable = (page: Page) => async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true';

  /** Saves of the page with this method wait on their way until they are let through. */
  async function holdSave(page: Page, method: 'PATCH' | 'POST') {
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    const save = { held: 0, letThrough };
    await page.route(SAVES, async (route) => {
      if (route.request().method() !== method) return route.fallback();
      save.held += 1;
      await holdRequest(page, route.request(), through);
      return route.fallback();
    });
    return save;
  }

  for (const seconds of [6, 9]) {
    test(`alone, and the tab is closed after ${seconds} s: the line is stored`, async ({ page, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      const passTime = await loseLine(page, net);
      await passTime(async (passed) => passed >= seconds * 1000);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      await page.close();
      await expect.poll(() => storedLines(request, plan)).toEqual([...TEXT, 'the lost line']);
    });
  }

  for (const as of ['no live editing', 'offline'] as const) {
    test(`on a new page that has no text yet (${as}): the line is stored`, async ({ page, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, null);
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      const passTime = await loseLine(page, net, as);
      await net.drop('no live editing');
      await passTime(async () => (await storedLines(request, plan)).length > 0);
      await expectLines(request, plan, [page], ['the lost line']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  for (const as of ['no live editing', 'offline'] as const) {
    test(`the 15 minutes of the access token are over by then (${as}): the person stays signed in, and the line is stored`, async ({ page, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      await expectEditable(page);
      const renewals: number[] = [];
      page.on('response', (response) => {
        if (response.url().endsWith('/api/auth/refresh')) renewals.push(response.status());
      });
      await expireStoredAccess(page);
      const passTime = await loseLine(page, net, as);
      await net.drop('no live editing');
      await passTime(async () => (await storedLines(request, plan)).length > TEXT.length);
      await expectLines(request, plan, [page], [...TEXT, 'the lost line']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      expect(renewals, 'renewed once').toEqual([200]);
    });
  }

  for (const [who, long] of [['someone else', false], ['someone else', true], ['another tab of the same person', false]] as const) {
    test(`${who} is on the page as well${long ? ', and it takes a minute' : ''}: the line is stored`, async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      if (who !== 'someone else') {
        await theirs.goto('about:blank');
        const tab = await page.context().newPage();
        await tab.goto('/');
        await clickInSidebar(tab, plan.title);
        await expectEditable(tab);
      }
      const passTime = await loseLine(page, net, long ? 'offline' : undefined);
      if (long) {
        await page.clock.runFor(60_000);
        await net.drop('no live editing');
      }
      await passTime(() => savedAs(page, request, plan, (lines) => lines.length > TEXT.length));
      await expectLines(request, plan, [page], [...TEXT, 'the lost line']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      await context.close();
    });
  }

  for (const seconds of [4.5, 8]) {
    for (const bob of ['has left', 'only reads', 'typed a word a second ago'] as const) {
      test(`the page was last written by someone else, who ${bob}; live editing is away for ${seconds} s: the line is stored`, async ({ page, browser, request }) => {
        const { plan, theirs, net, context } = await annAndBob(page, browser, request);
        await typeLine(theirs, 'by Bob');
        let before = [...TEXT, 'by Bob'];
        await expectLines(request, plan, [page, theirs], before);
        if (bob === 'has left') await context.close();
        if (bob === 'typed a word a second ago') {
          await theirs.keyboard.type(' too');
          before = [...TEXT, 'by Bob too'];
          await expect.poll(() => shownLines(page)).toEqual(before);
        }
        const passTime = await loseLine(page, net);
        await passTime(async (passed) => passed >= seconds * 1000);
        net.restore();
        await passTime(async () => (await storedLines(request, plan)).includes('the lost line'));
        await expectLines(request, plan, bob === 'has left' ? [page] : [page, theirs], [...before, 'the lost line']);
        await expect(page.getByText(CONFLICT)).toHaveCount(0);
        await context.close();
      });
    }
  }

  test('without any network at that moment, and the page was last written by someone else: nothing is known, the person chooses', async ({ page, browser, request }) => {
    const { plan, theirs, net, context } = await annAndBob(page, browser, request);
    await typeLine(theirs, 'by Bob');
    const before = [...TEXT, 'by Bob'];
    await expectLines(request, plan, [page, theirs], before);
    const passTime = await loseLine(page, net, 'offline');
    await net.drop('no live editing');
    await passTime(() => page.getByText(CONFLICT).isVisible());
    expect(await shownLines(page)).toEqual([...before, 'the lost line']);
    expect(await storedLines(request, plan)).toEqual(before);
    await context.close();
  });

  for (const last of ['here', 'by someone else'] as const) {
    test(`a line deleted here, someone else only reads, the page was last written ${last}: it stays deleted`, async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      const before = last === 'here' ? TEXT : [...TEXT, 'by Bob'];
      if (last === 'by someone else') await typeLine(theirs, 'by Bob');
      await expectLines(request, plan, [page, theirs], before);
      await loseEdit(page, net, () => removeLines(page, 'And this line'));
      await passTimeUntil(page, typable(page));
      net.restore();
      await backLive(page);
      await expectLines(request, plan, [page, theirs], before.filter((text) => text !== 'And this line'));
      for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
      await context.close();
    });
  }

  for (const seconds of [8, 20]) {
    test(`two tabs of one person, a line on its way in both, live editing is away for ${seconds} s: both lines stay, and nobody is asked`, async ({ page, context, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, content(TEXT));
      const tabs = [page, await context.newPage()];
      // One clock for both.
      await page.clock.install();
      const nets = [await Network.on(tabs[0]), await Network.on(tabs[1])];
      await openAs(page, ann, plan);
      await expectEditable(page);
      await tabs[1].goto(page.url());
      await expectEditable(tabs[1]);
      // Neither tab hears that the other one is gone.
      for (const net of nets) net.slow = [];
      await Promise.all(tabs.map((tab, i) => loseEdit(tab, nets[i], () => insertAtEnd(tab, content([`lost in tab ${i}`])))));
      const passTime = await stopTime(page);
      await passTime(async (passed) => passed >= seconds * 1000);
      for (const net of nets) {
        net.slow = null;
        net.restore();
      }
      const both = tabs.map((_, i) => `lost in tab ${i}`);
      // The tab that was first has the line of the other one with its next look at the page, within half a minute.
      const isThere = async (tab: Page) => (await shownLines(tab)).length === TEXT.length + 2;
      await passTimeUntil(page, async () => (await isThere(tabs[0])) && (await isThere(tabs[1])));
      const all = await storedLines(request, plan);
      expect(all.slice(TEXT.length).sort()).toEqual(both);
      await expectLines(request, plan, tabs, all);
      for (const tab of tabs) await expect(tab.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  // Live editing would start over for Bob with a save, so it waits up to half a minute.
  for (const does of ['types a line', 'deletes a line of hers'] as const) {
    for (const when of ['and it is stored', 'just before REST reads the page', 'between the read and the save'] as const) {
      // What Bob deletes after the read was on the page that REST went on from, so that is certain too.
      const isAsked = does === 'deletes a line of hers' && when !== 'between the read and the save';
      test(`someone else ${does}, ${when}: ${isAsked ? 'the person chooses' : 'what both did stays, and nobody is asked'}`, async ({ page, browser, request }) => {
        const { plan, theirs, net, theirNet, context } = await annAndBob(page, browser, request);
        await typeStored(page, 'Ann wrote this');
        await expectLines(request, plan, [page, theirs], [...TEXT, 'Ann wrote this']);
        const save = when === 'between the read and the save' ? await holdSave(page, 'PATCH') : null;
        const passTime = await loseLine(page, net);
        if (when === 'just before REST reads the page') {
          await passTime(async (passed) => passed >= 3_700);
          await expectFrozen(page);
        }
        if (save) await passTime(async () => save.held > 0);
        const taken = theirNet.edits;
        if (does === 'types a line') await insertAtEnd(theirs, content(['by Bob']));
        else await removeLines(theirs, 'Ann wrote this');
        await expect.poll(() => theirNet.edits).toBeGreaterThan(taken);
        const bobs = does === 'types a line' ? [...TEXT, 'Ann wrote this', 'by Bob'] : TEXT;
        if (when === 'and it is stored') await expectLines(request, plan, [theirs], bobs);
        save?.letThrough();
        if (isAsked) {
          await passTime(() => page.getByText(CONFLICT).isVisible());
          expect(await shownLines(page)).toEqual([...TEXT, 'Ann wrote this', 'the lost line']);
          expect(await storedLines(request, plan)).toEqual(bobs);
          expect(await shownLines(theirs)).toEqual(bobs);
        } else {
          await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('the lost line'));
          await expectLines(request, plan, [page, theirs], [...bobs, 'the lost line']);
          for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
        }
        await context.close();
      });
    }
  }

  test('on a new page without text, where someone else types the first line between the read and the save: both lines stay, and nobody is asked', async ({ page, browser, request }) => {
    const { plan, theirs, net, theirNet, context } = await annAndBob(page, browser, request, null);
    const save = await holdSave(page, 'POST');
    const passTime = await loseLine(page, net);
    await passTime(async () => save.held > 0);
    const taken = theirNet.edits;
    await insertAtEnd(theirs, content(['by Bob']));
    await expect.poll(() => theirNet.edits).toBeGreaterThan(taken);
    save.letThrough();
    await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('the lost line'));
    await expectLines(request, plan, [page, theirs], ['by Bob', 'the lost line']);
    for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
    await context.close();
  });

  for (const who of ['two people', 'two tabs of one person'] as const) {
    test(`on a new page without text ${who} type a first line each, saved at the same moment: both lines are stored once, and nobody is asked`, async ({ page, browser, context, request }) => {
      const ann = await newUser(request, 'Ann Owner');
      const plan = await newSafePage(request, ann, null);
      const theirContext = who === 'two people' ? await browser.newContext() : context;
      const screens = [page, await theirContext.newPage()];
      // Two tabs of one browser have one clock.
      const clocks = who === 'two people' ? screens : [page];
      for (const screen of clocks) await screen.clock.install();
      const nets = [await Network.on(screens[0]), await Network.on(screens[1])];
      await openAs(page, ann, plan);
      await expectEditable(page);
      if (who === 'two people') await openAs(screens[1], await memberOf(request, plan, 'editor', 'Bob Editor'), plan);
      else await screens[1].goto(page.url());
      await expectEditable(screens[1]);
      const saves = [await holdSave(screens[0], 'POST'), await holdSave(screens[1], 'POST')];
      // Neither hears what the other one types.
      for (const net of nets) net.slow = [];
      const line = (screen: number) => `the first line of ${screen}`;
      await Promise.all(screens.map((screen, i) => loseEdit(screen, nets[i], () => insertAtEnd(screen, content([line(i)])))));
      const pass = await Promise.all(clocks.map((screen) => stopTime(screen)));
      const passTime = (done: () => Promise<boolean>) => Promise.all(pass.map((passOn) => passOn(done)));
      await passTime(async () => saves.every((save) => save.held === 1));
      for (const save of saves) save.letThrough();
      // The one that was first has the line of the other one with its next look at the page, within half a minute.
      const isThere = async (screen: Page) => (await shownLines(screen)).length === 2;
      await Promise.all(clocks.map((screen) => passTimeUntil(screen, async () => (await isThere(screens[0])) && (await isThere(screens[1])))));

      const all = await storedLines(request, plan);
      expect([...all].sort()).toEqual([line(0), line(1)]);
      await expectLines(request, plan, screens, all);
      for (const screen of screens) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
      const blocks = (await (await request.get(`/api/pages/${plan.id}/blocks`, { headers: authz(ann) })).json()) as Array<{ type: string }>;
      expect(blocks.filter((block) => block.type === 'doc'), 'a page shows only its first document').toHaveLength(1);
      if (who === 'two people') await theirContext.close();
    });
  }

  test('the live document takes its time to arrive: nobody is asked in the meantime, and the line is stored', async ({ page, browser, request }) => {
    const { plan, theirs, net, context } = await annAndBob(page, browser, request);
    const passTime = await loseLine(page, net, 'offline');
    await page.clock.runFor(6_000);
    net.slow = [];
    let reads = 0;
    page.on('requestfinished', (sent) => (reads += READS.test(new URL(sent.url()).pathname) ? 1 : 0));
    net.restore();
    await passTime(async () => net.slow!.length > 0 && reads > 0);
    // REST has the page as it is stored, and could take over.
    await passTime(async (passed) => passed >= 5_000);
    await expectFrozen(page);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    for (const arrive of net.slow.splice(0)) arrive();
    net.slow = null;
    await backLive(page);
    await expectLines(request, plan, [page, theirs], [...TEXT, 'the lost line']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await context.close();
  });

  // The page as it is stored was put there from outside, so it is no sign that words never arrived.
  test('alone, and the same person saves the page elsewhere without the line: the person chooses', async ({ page, request }) => {
    const ann = await newUser(request, 'Ann Owner');
    const plan = await newSafePage(request, ann, content(TEXT));
    await page.clock.install();
    await openAs(page, ann, plan);
    await expectEditable(page);
    await typeStored(page, 'taken out again');
    await expectLines(request, plan, [page], [...TEXT, 'taken out again']);
    await failRequests(page, TICKET, 503);
    await saveOverRest(request, plan, content(TEXT));
    await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
    expect(await shownLines(page)).toEqual([...TEXT, 'taken out again']);
    expect(await storedLines(request, plan)).toEqual(TEXT);
  });

  for (const does of ['deletes a line', 'only looks']) {
    test(`someone else comes, ${does} and leaves while it is away: ${does === 'only looks' ? 'the line is stored' : 'the person chooses'}`, async ({ page, browser, request }) => {
      const { plan, owner: ann, other: bob } = await pageOfTwo(request, content(TEXT), ['Ann Owner', 'Bob Editor']);
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, ann, plan);
      let passTime: Awaited<ReturnType<typeof stopTime>>;
      if (does === 'only looks') {
        passTime = await loseLine(page, net);
      } else {
        // This one did arrive, so there is something to delete.
        await expectEditable(page);
        const before = net.edits;
        await insertAtEnd(page, content(['the lost line']));
        await expect.poll(() => net.edits).toBeGreaterThan(before);
        await dropLive(page, net);
        await expectFrozen(page);
        passTime = await stopTime(page);
      }
      const context = await browser.newContext();
      const theirs = await context.newPage();
      await openAs(theirs, bob, plan);
      await expectEditable(theirs);
      if (does === 'deletes a line') {
        await deleteLine(theirs, 'the lost line');
        await expect.poll(() => storedLines(request, plan)).toEqual(TEXT);
      }
      await context.close();
      if (does === 'deletes a line') {
        await passTime(() => page.getByText(CONFLICT).isVisible());
        expect(await storedLines(request, plan)).toEqual(TEXT);
      } else {
        await passTime(typable(page));
        await expect(page.getByText(CONFLICT)).toHaveCount(0);
        await expectLines(request, plan, [page], [...TEXT, 'the lost line']);
      }
      expect(await shownLines(page)).toEqual([...TEXT, 'the lost line']);
    });
  }
});
