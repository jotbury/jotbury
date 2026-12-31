import type { APIRequestContext, Browser, Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, newUser, readSession, type TestUser } from '../helpers.ts';
import {
  authz, backLive, bodyOf, clickInSidebar, editedOver, expectEditable, expectFrozen, expectLines, failRequests, holdRequest, line, memberOf, Network, newSafePage, nextSaveHangs,
  openAs, outsiderOf, pageOfTwo, passTimeUntil, READS, type SafePage, SAVES, saveOverRest, saveStatus, shownLines, stopTime, storedLines, TICKET, typeAtEnd, typeLine, untilOver,
} from './live-page.ts';

// Whoever leaves takes no words along that could have been stored (2026-12-22): another page, a closed or refreshed tab,
// "Log out". Nobody's text is replaced for it: what somebody else changed meanwhile stays as it is.

const TEXT = ['Keep this text', 'And this line'];
const WITH_WORDS = [TEXT[0], `${TEXT[1]} and this`];
const CONFLICT = 'Someone else changed this page while you were editing.';
// Browsers send no more than 64 KB for a tab that has gone. A known limit while REST owns such a page: what was typed since the
// last pause of 0.6 s is lost.
const OVER_64_KB = [TEXT[0], 'lorem ipsum '.repeat(6_000).trim()];
const endingIn = (words: string, [first, last]: string[]) => [first, last + words];
const content = (lines: string[]) => lines.map(line);

const PEOPLE = ['the owner', 'a guest'] as const;
type Who = (typeof PEOPLE)[number];

/** A page that REST owns, because this server has no live editing, and a second page beside it. The time stands still. */
async function overRest(page: Page, request: APIRequestContext, text: string[] | null = TEXT, who: Who = 'the owner') {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, text && content(text));
  const next = await newSafePage(request, owner, content(['Another page']));
  const person = who === 'the owner' ? owner : await outsiderOf(request, [plan, next], 'Gwen Guest');
  await page.clock.install();
  const noLiveEditing = await failRequests(page, TICKET, 404);
  await openAs(page, person, plan);
  await expectEditable(page);
  return { plan, next, owner, noLiveEditing, passTime: await stopTime(page) };
}

/** Saves fail from now on, and the page says so. */
async function savesFail(page: Page, passTime: Awaited<ReturnType<typeof stopTime>>) {
  const failing = await failRequests(page, SAVES, 503, ['POST', 'PATCH']);
  await typeAtEnd(page, ' and this');
  await passTime(async () => failing.count() > 0);
  await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
  return failing;
}

const NEVER = new Promise<void>(() => {});

/** What becomes of the next saves of the page, in this order. `lost`: it is stored, and its answer is lost, if it is not refused. */
async function saveBy(page: Page, ...next: Array<'lost' | 'never arrives' | 'hangs' | 'arrives'>): Promise<{ readonly left: number }> {
  await page.route(SAVES, async (route) => {
    if (route.request().method() === 'GET' || next.length === 0) return route.fallback();
    const how = next.shift()!;
    if (how === 'hangs') return holdRequest(page, route.request(), NEVER);
    if (how === 'never arrives') return route.abort('connectionreset');
    const answer = await route.fetch();
    if (how === 'arrives') return route.fulfill({ response: answer });
    if (answer.ok()) return route.abort('connectionreset');
    next.unshift(how);
    await route.fulfill({ response: answer });
  });
  return { get left() { return next.length; } };
}

/** A new tab of the same browser. */
const anotherTab = async (page: Page): Promise<Page> => page.context().newPage();

test.describe('without live editing', () => {
  test('the tab is closed right after the last word: it is stored', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    await typeAtEnd(page, ' and this');
    expect(await storedLines(request, plan)).toEqual(TEXT);
    await page.close();
    await expectLines(request, plan, [], WITH_WORDS);
  });

  test('the tab is closed while saving is paused: the words are stored once the server is back', async ({ page, request }) => {
    const { plan, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await failing.stop();
    expect(await storedLines(request, plan)).toEqual(TEXT);
    await page.close();
    await expectLines(request, plan, [], WITH_WORDS);
  });

  const pages: Array<[string, string[] | null]> = [['a save', TEXT], ['the first save of a new page', null]];
  for (const [what, text] of pages) {
    for (const leaves of [false, true]) {
      test(`${what} arrives and its answer is lost, and more is typed${leaves ? ' before going to another page' : ''}: every word is stored, and nobody is asked`, async ({ page, request }) => {
        const { plan, next, passTime } = await overRest(page, request, text);
        await page.route(SAVES, async (route) => {
          await route.fetch();
          await route.abort('connectionreset');
        }, { times: 1 });
        await typeAtEnd(page, ' and this');
        await passTime(async () => (await saveStatus(page).textContent()) === 'Saving paused, retrying');
        const before = text ? WITH_WORDS : [' and this'];
        expect(await storedLines(request, plan)).toEqual(before);
        await typeAtEnd(page, ', and more');
        if (leaves) await clickInSidebar(page, next.title);
        await passTime(async () => (await storedLines(request, plan)).join() === `${before.join()}, and more`);
        await expect(page.getByText(CONFLICT)).toHaveCount(0);
      });
    }
  }

  for (const who of PEOPLE) {
    test(`${who}: the answers to two saves are lost, and nobody else is there: every word is stored without a question`, async ({ page, request }) => {
      const { plan, passTime } = await overRest(page, request, TEXT, who);
      await saveBy(page, 'lost', 'lost');
      for (const words of [' AAA', ' BBB']) {
        await typeAtEnd(page, words);
        await passTime(async () => (await storedLines(request, plan))[1].endsWith(words));
      }
      await typeAtEnd(page, ' CCC');
      await passTime(async () => (await storedLines(request, plan))[1].endsWith(' CCC'));
      await expectLines(request, plan, [page], endingIn(' AAA BBB CCC', TEXT));
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });

    // The page is back at a text of this person, but it was not this person who brought it there.
    test(`${who}: the answers to two saves are lost, and somebody else takes the words of the second out again: they stay out, and the person is asked`, async ({ page, request }) => {
      const { plan, passTime } = await overRest(page, request, TEXT, who);
      await saveBy(page, 'lost', 'lost');
      for (const words of [' AAA', ' BBB']) {
        await typeAtEnd(page, words);
        await passTime(async () => (await storedLines(request, plan))[1].endsWith(words));
      }
      await saveOverRest(request, plan, content(endingIn(' AAA', TEXT)));
      await passTime(() => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(endingIn(' AAA BBB', TEXT));
      await staysAs(request, plan, endingIn(' AAA', TEXT));
    });
  }

  for (const where of ['on the page', 'on another page'] as const) {
    test(`a save is stored without an answer, and then the server is away for ten minutes, ${where}: every word is stored after that`, async ({ page, request }) => {
      const { plan, next, passTime } = await overRest(page, request);
      const failing = await failRequests(page, SAVES, 503, ['POST', 'PATCH']);
      const looks = await failRequests(page, /\/api\/blocks\/[^/]+\/version$/, 503);
      const saves = await saveBy(page, 'lost');
      await typeAtEnd(page, ' AAA');
      await passTime(async () => saves.left === 0);
      await typeAtEnd(page, ' BBB');
      if (where === 'on another page') {
        await clickInSidebar(page, next.title);
        await expect.poll(() => shownLines(page)).toEqual(['Another page']);
      }
      // What the page asks for by itself does not get through either: 40 minutes of it, asked for within seconds, would be more
      // than the server allows a person in a minute.
      const away = await failRequests(page, /\/api\/(?!blocks)/, 503);
      // More tries than there are saves that the editor remembers.
      await expect
        .poll(async () => {
          await page.clock.runFor(60_000);
          return failing.count();
        }, { intervals: [50], timeout: 20_000 })
        .toBeGreaterThanOrEqual(40);
      expect(await storedLines(request, plan)).toEqual(endingIn(' AAA', TEXT));
      let answered = false;
      page.on('response', (answer) => {
        if (SAVES.test(new URL(answer.url()).pathname) && answer.request().method() !== 'GET' && answer.ok()) answered = true;
      });
      await away.stop();
      await failing.stop();
      await passTime(async () => answered);
      expect(await storedLines(request, plan)).toEqual(endingIn(' AAA BBB', TEXT));
      await looks.stop();
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('a save is stored without an answer, and the look at the page every 30 s comes before the next save: it was their own, so nobody is asked, and every word is stored once', async ({ page, request }) => {
    const { plan, passTime } = await overRest(page, request);
    const failing = await failRequests(page, SAVES, 503, ['POST', 'PATCH']);
    const saves = await saveBy(page, 'lost');
    let looks = 0;
    page.on('requestfinished', (sent) => void (looks += /\/api\/blocks\/[^/]+\/version$/.test(new URL(sent.url()).pathname) ? 1 : 0));
    await typeAtEnd(page, ' AAA');
    await passTime(async () => saves.left === 0);
    await typeAtEnd(page, ' BBB');
    await passTimeUntil(page, async () => looks > 1);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    expect(await shownLines(page)).toEqual(endingIn(' AAA BBB', TEXT));
    expect(await storedLines(request, plan)).toEqual(endingIn(' AAA', TEXT));
    await failing.stop();
    await passTimeUntil(page, async () => (await storedLines(request, plan))[1].endsWith(' BBB'));
    await expectLines(request, plan, [page], endingIn(' AAA BBB', TEXT));
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  // Only what was sent on top of the version that is stored can have got through, and only as the next version.
  for (const [when, after] of [['before the next try', []], ['after the next try', ['arrives', 'never arrives']]] as const) {
    test(`the first of two saves never arrives, the answer to the second is lost, and somebody else goes back to the text of the first ${when}: it stays, and the person is asked`, async ({ page, request }) => {
      const { plan, passTime } = await overRest(page, request);
      // The next try is refused, and the page is read. The one after that goes on from the second save.
      const saves = await saveBy(page, 'never arrives', 'lost', ...after);
      await typeAtEnd(page, ' AAA');
      await passTime(async () => saves.left === 1 + after.length);
      await typeAtEnd(page, ' BBB');
      await passTime(async () => saves.left === 0);
      await expect.poll(() => storedLines(request, plan)).toEqual(endingIn(' AAA BBB', TEXT));
      await saveOverRest(request, plan, content(endingIn(' AAA', TEXT)));
      await passTime(() => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(endingIn(' AAA BBB', TEXT));
      await staysAs(request, plan, endingIn(' AAA', TEXT));
    });
  }

  test('the answer to a save is lost, the page is left and opened again with more words, and somebody else goes back to the text before all that: it stays, and the person is asked', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const saves = await saveBy(page, 'lost', 'hangs', 'never arrives');
    await typeAtEnd(page, ' AAA');
    await passTime(async () => saves.left === 2);
    await typeAtEnd(page, ' BBB');
    await passTime(async () => saves.left === 1);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await clickInSidebar(page, plan.title);
    await passTime(async () => saves.left === 0);
    expect(await shownLines(page)).toEqual(endingIn(' AAA BBB', TEXT));
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await saveOverRest(request, plan, content(TEXT));
    await passTime(() => page.getByText(CONFLICT).isVisible());
    expect(await shownLines(page)).toEqual(endingIn(' AAA BBB', TEXT));
    await staysAs(request, plan, TEXT);
  });

  test('the tab is closed, and somebody else saved the page meanwhile: their text stays as it is', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    const theirs = [...TEXT, 'saved by somebody else'];
    await saveOverRest(request, plan, content(theirs));
    await typeAtEnd(page, ' and this');
    await page.close();
    await staysAs(request, plan, theirs);
  });

  test('the browser keeps the page it closed, and shows it again: the person goes on without a question', async ({ page, request }) => {
    const { plan, passTime } = await overRest(page, request);
    await typeAtEnd(page, ' and this');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await typeAtEnd(page, ', and more');
    const lines = [TEXT[0], `${TEXT[1]} and this, and more`];
    await passTime(async () => (await storedLines(request, plan))[1] === lines[1]);
    await expectLines(request, plan, [page], lines);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the browser keeps the page it closed, and the answer to its last save is late: the person goes on without a question', async ({ page, request }) => {
    const { plan, passTime } = await overRest(page, request);
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    await page.route(SAVES, async (route) => {
      const answer = await route.fetch();
      await holdRequest(page, route.request(), through);
      await route.fulfill({ response: answer });
    }, { times: 1 });
    await typeAtEnd(page, ' and this');
    const answered = page.waitForResponse((answer) => SAVES.test(answer.url()));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect.poll(() => storedLines(request, plan)).toEqual(WITH_WORDS);
    // The next save may not go ahead of that answer: it would then bring the page back to an older version.
    await typeAtEnd(page, ', and more');
    await passTime(async (passed) => passed > 5_000);
    letThrough();
    await answered;
    const stored = async () => (await storedLines(request, plan))[1];
    await passTime(async () => (await stored()) === `${TEXT[1]} and this, and more`);
    await typeAtEnd(page, ', and the rest');
    await passTime(async () => (await stored()) === `${TEXT[1]} and this, and more, and the rest`);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('a page over 64 KB is closed right after the last word: what was stored before stays whole', async ({ page, request }) => {
    const { plan } = await overRest(page, request, OVER_64_KB);
    await typeAtEnd(page, ' and this');
    await page.close();
    await staysAs(request, plan, OVER_64_KB);
  });

  test('the browser keeps a page over 64 KB that it closed, and shows it again: the words are stored with the next save', async ({ page, request }) => {
    const { plan, passTime } = await overRest(page, request, OVER_64_KB);
    await typeAtEnd(page, ' and this');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(saveStatus(page)).not.toHaveText('Saving paused, retrying');
    const lines = [TEXT[0], `${OVER_64_KB[1]} and this`];
    await passTime(async () => (await storedLines(request, plan))[1] === lines[1]);
    await expectLines(request, plan, [page], lines);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('to another page while saving is paused: the words are stored as soon as the server is back', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    const before = failing.count();
    await passTime(async () => failing.count() > before);
    await failing.stop();
    await passTime(async () => (await storedLines(request, plan)).length === TEXT.length && (await storedLines(request, plan))[1] === WITH_WORDS[1]);
    await clickInSidebar(page, plan.title);
    await expectLines(request, plan, [page], WITH_WORDS);
    expect(await storedLines(request, next)).toEqual(['Another page']);
  });

  test('back on the page before the next try: the words are sent at once', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await failing.stop();
    await clickInSidebar(page, plan.title); // the time stands still
    await expect.poll(() => storedLines(request, plan)).toEqual(WITH_WORDS);
  });

  test('to another page while saving is paused, and the tab is closed there: the words are stored', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await failing.stop();
    await page.close();
    await expectLines(request, plan, [], WITH_WORDS);
  });

  test('to another page while saving is paused, and somebody else changes the page: their text stays as it is', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await failing.stop();
    const theirs = [...TEXT, 'saved by somebody else'];
    await saveOverRest(request, plan, content(theirs));
    const refused = page.waitForResponse((answer) => SAVES.test(answer.url()) && answer.status() === 409);
    await passTime(async () => Promise.race([refused.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10))]));
    await staysAs(request, plan, theirs);
  });

  test('to another page while saving is paused, then the person signs out: nothing is sent for the next one', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const colleague = await newUser(request, 'Cleo Second');
    const hers = await newSafePage(request, colleague, content(['Her own page']));
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await chooseWorkspaceMenuItem(page, 'Log out');
    await signInHere(page, colleague);
    await clickInSidebar(page, hers.title);
    await expect.poll(() => shownLines(page)).toEqual(['Her own page']);
    const before = failing.count();
    await page.clock.runFor(120_000);
    await expect.poll(() => shownLines(page)).toEqual(['Her own page']);
    expect(failing.count()).toBe(before);
    expect(await storedLines(request, plan)).toEqual(TEXT);
  });
});

test.describe('back on the page while its last words are not stored yet', () => {
  const MORE = [TEXT[0], `${TEXT[1]} and this, and more`];
  const loading = (page: Page) => page.getByText('Loading page…');

  /**
   * The person typed ` and this` and went to another page at once. That save stays on its way to the server, or its answer
   * on the way back, until `letThrough`. Later ones are not held. `more` is typed once that save has gone out.
   */
  async function wordsOnTheirWay(page: Page, request: APIRequestContext, held: 'the save' | 'its answer' = 'the save', more = '', who: Who = 'the owner') {
    const opened = await overRest(page, request, TEXT, who);
    let saves = 0;
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    await page.route(SAVES, async (route) => {
      if (route.request().method() === 'GET') return route.fallback();
      saves += 1;
      if (saves > 1) return route.fallback();
      const answer = held === 'its answer' ? await route.fetch() : null;
      await holdRequest(page, route.request(), through);
      await (answer ? route.fulfill({ response: answer }) : route.fallback());
    });
    await typeAtEnd(page, ' and this');
    if (more) {
      await opened.passTime(async () => saves === 1);
      await typeAtEnd(page, more);
    }
    await clickInSidebar(page, opened.next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await expect.poll(() => saves).toBe(1);
    if (held === 'its answer') await expect.poll(() => storedLines(request, opened.plan)).toEqual(WITH_WORDS);
    return { ...opened, letThrough, saves: () => saves };
  }

  /** The words are on the screen. The person types on, and every word is stored, once and without a question. */
  async function goesOn(page: Page, request: APIRequestContext, plan: SafePage, passTime: Awaited<ReturnType<typeof stopTime>>) {
    await expect.poll(() => shownLines(page)).toEqual(WITH_WORDS);
    await typeAtEnd(page, ', and more');
    await passTime(async () => (await storedLines(request, plan))[1] === MORE[1]);
    await page.clock.runFor(2_000);
    await expectLines(request, plan, [page], MORE);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  }

  for (const held of ['the save', 'its answer'] as const) {
    test(`${held} is on its way: the page opens with the words after that`, async ({ page, request }) => {
      const { plan, passTime, letThrough } = await wordsOnTheirWay(page, request, held);
      await clickInSidebar(page, plan.title);
      await expect(loading(page)).toBeVisible();
      await page.clock.runFor(2_900);
      await expect(loading(page)).toBeVisible();
      letThrough();
      await goesOn(page, request, plan, passTime);
    });

    test(`${held} is on its way, and live editing is back: the page opens with the words after that`, async ({ page, request }) => {
      const { plan, passTime, letThrough, noLiveEditing } = await wordsOnTheirWay(page, request, held);
      await noLiveEditing.stop();
      let connections = 0;
      page.on('request', (sent) => (connections += sent.url().endsWith('/api/collab/ticket') ? 1 : 0));
      await clickInSidebar(page, plan.title);
      await expect(loading(page)).toBeVisible();
      await page.clock.runFor(2_900);
      expect(connections).toBe(0); // the server ends a live connection that gets between it and the save
      letThrough();
      await passTime(async () => !(await loading(page).isVisible()) && (await saveStatus(page).count()) > 0);
      await untilOver(page, 'live'); // the time stands still: at the first try
      expect(connections).toBe(1);
      await goesOn(page, request, plan, passTime);
    });
  }

  test('the server does not answer for more than three seconds: the page opens with the words all the same', async ({ page, request }) => {
    const { plan, passTime, letThrough, saves } = await wordsOnTheirWay(page, request);
    await clickInSidebar(page, plan.title);
    await expect(loading(page)).toBeVisible();
    await page.clock.runFor(3_000);
    await goesOn(page, request, plan, passTime);
    letThrough(); // too late: the page has moved on
    await staysAs(request, plan, MORE);
    expect(saves()).toBe(3);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the server does not answer, and live editing is back: the page opens with the words, and goes live with them', async ({ page, request }) => {
    const { plan, passTime, letThrough, noLiveEditing } = await wordsOnTheirWay(page, request);
    await noLiveEditing.stop();
    await clickInSidebar(page, plan.title);
    await passTime(async (passed) => passed > 3_000 && !(await loading(page).isVisible()) && (await shownLines(page)).length > 0);
    await expect.poll(() => shownLines(page)).toEqual(WITH_WORDS);
    await passTime(async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true' && (await editedOver(page)) === 'live');
    await goesOn(page, request, plan, passTime);
    letThrough();
    await staysAs(request, plan, MORE);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  /** A slow server that works through one save after the other: the one that is held gets there just before the next. */
  async function getsThroughJustBefore(page: Page, request: APIRequestContext, plan: SafePage, letThrough: () => void) {
    const refused = page.waitForResponse((answer) => SAVES.test(answer.url()) && answer.status() === 409);
    await page.route(SAVES, async (route) => {
      if (route.request().method() === 'GET') return route.fallback();
      letThrough();
      await expect.poll(() => storedLines(request, plan)).toEqual(WITH_WORDS);
      await route.fallback();
    }, { times: 1 });
    return () => refused;
  }

  for (const live of [false, true]) {
    test(`the save gets through after all, just before the page that opened with its words saves them${live ? ', and live editing is back' : ''}: nobody is asked`, async ({ page, request }) => {
      const { plan, passTime, letThrough, noLiveEditing } = await wordsOnTheirWay(page, request);
      if (live) await noLiveEditing.stop();
      const refused = await getsThroughJustBefore(page, request, plan, letThrough);
      await clickInSidebar(page, plan.title);
      await passTime(async (passed) => passed > 3_000 && !(await loading(page).isVisible()) && (await shownLines(page)).length > 0);
      await refused();
      if (live) await passTime(async () => (await editedOver(page)) === 'live');
      await goesOn(page, request, plan, passTime);
      await staysAs(request, plan, MORE);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('the first of two saves gets through after all, just before the page that opened with the words of both saves them: nobody is asked', async ({ page, request }) => {
    const { plan, passTime, letThrough, saves } = await wordsOnTheirWay(page, request, 'the save', ', and more');
    expect(saves(), 'the second one waits for the first').toBe(1);
    const refused = await getsThroughJustBefore(page, request, plan, letThrough);
    await clickInSidebar(page, plan.title);
    await passTime(async (passed) => passed > 3_000 && !(await loading(page).isVisible()) && (await shownLines(page)).length > 0);
    await refused();
    await passTime(async () => (await storedLines(request, plan))[1] === MORE[1]);
    await expectLines(request, plan, [page], MORE);
    await staysAs(request, plan, MORE);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the page goes live with the words of two saves, and only then the first is answered: the second is not sent any more', async ({ page, request }) => {
    const { plan, passTime, letThrough, saves, noLiveEditing } = await wordsOnTheirWay(page, request, 'the save', ', and more');
    await noLiveEditing.stop();
    await clickInSidebar(page, plan.title);
    await passTime(async (passed) => passed > 3_000 && !(await loading(page).isVisible()) && (await shownLines(page)).length > 0);
    await passTime(async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true' && (await editedOver(page)) === 'live');
    await expectLines(request, plan, [page], MORE);
    const before = saves();
    await typeAtEnd(page, ', and the rest');
    const answered = page.waitForResponse((answer) => SAVES.test(answer.url()) && answer.request().method() !== 'GET');
    letThrough();
    expect((await answered).status()).toBe(412);
    const all = `${MORE[1]}, and the rest`;
    await passTime(async () => (await storedLines(request, plan))[1] === all);
    await expectLines(request, plan, [page], [TEXT[0], all]);
    expect(saves(), 'live editing has the page').toBe(before);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('saving is still paused: the page opens with the words, says so, and stores them once the server is back', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await clickInSidebar(page, plan.title);
    await passTime(async () => !(await loading(page).isVisible()));
    await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
    await failing.stop();
    await goesOn(page, request, plan, passTime);
  });

  for (const who of PEOPLE) {
    for (const live of [false, true]) {
      test(`${who}: the words are stored without an answer, and somebody else takes them out again${live ? ', and live editing is back' : ''}: they stay out, and the person is asked`, async ({ page, request }) => {
        const { plan, passTime, noLiveEditing } = await wordsOnTheirWay(page, request, 'its answer', '', who);
        await saveOverRest(request, plan, content(TEXT));
        if (live) await noLiveEditing.stop();
        await clickInSidebar(page, plan.title);
        await passTime(() => page.getByText(CONFLICT).isVisible());
        expect(await shownLines(page)).toEqual(WITH_WORDS);
        await staysAs(request, plan, TEXT);
      });
    }
  }

  /** The version of the page before ` and this`, brought back in this tab. The page is shown anew then. */
  async function restoreHere(page: Page): Promise<void> {
    await page.getByRole('button', { name: 'Page options' }).click();
    await page.getByRole('menuitem', { name: 'Page history' }).click();
    await page.getByRole('listbox', { name: 'Version list' }).getByRole('option').last().click();
    await page.getByRole('button', { name: 'Restore this version' }).click();
    await page.getByRole('button', { name: 'Confirm restore' }).click();
  }

  async function restoreElsewhere(request: APIRequestContext, plan: SafePage): Promise<void> {
    const listed = await request.get(`/api/pages/${plan.id}/versions`, { headers: authz(plan.owner) });
    const { items } = (await listed.json()) as { items: Array<{ id: string }> };
    const restored = await request.post(`/api/pages/${plan.id}/versions/${items.at(-1)!.id}/restore`, { headers: authz(plan.owner) });
    expect(restored.ok(), await restored.text()).toBeTruthy();
  }

  // What was restored is an earlier text of the person who typed, so the text alone says that nothing has happened.
  for (const by of ['the same person', 'somebody else'] as const) {
    for (const [what, choice] of [
      ['only the first save hangs', 'Load their version'],
      ['every save hangs', 'Load their version'],
      ['saving is paused, and the server is back just then', 'Keep mine'],
    ] as const) {
      test(`${by} restores an earlier version while the last words are not stored (${what}): it stays, and the person is asked`, async ({ page, request }) => {
        const { plan, next, passTime } = await overRest(page, request);
        let saves = 0;
        let stop = async () => {};
        if (what.startsWith('saving is paused')) stop = (await savesFail(page, passTime)).stop;
        else {
          await page.route(SAVES, async (route) => {
            if (route.request().method() === 'GET') return route.fallback();
            saves += 1;
            if (saves === 1 || what === 'every save hangs') await holdRequest(page, route.request(), NEVER);
            await route.fallback();
          });
          await typeAtEnd(page, ' and this');
          await passTime(async () => saves === 1);
        }
        if (by === 'the same person') {
          await page.route('**/restore', async (route) => {
            await stop();
            await route.fallback();
          });
          await restoreHere(page);
        } else {
          await clickInSidebar(page, next.title);
          await expect.poll(() => shownLines(page)).toEqual(['Another page']);
          await restoreElsewhere(request, plan);
          await stop();
          await clickInSidebar(page, plan.title);
        }
        await passTime(() => page.getByText(CONFLICT).isVisible());
        expect(await shownLines(page)).toEqual(WITH_WORDS);
        await page.clock.runFor(20_000);
        await staysAs(request, plan, TEXT);
        await page.getByRole('button', { name: choice }).click();
        await expect(page.getByText(CONFLICT)).toHaveCount(0);
        await expectLines(request, plan, [page], choice === 'Keep mine' ? WITH_WORDS : TEXT);
      });
    }
  }

  // Refused while another page is on the screen: nobody can be asked there.
  for (const live of [false, true]) {
    test(`the words are refused because somebody else has changed the same line: the person is asked once they are back${live ? ', also with live editing' : ''}`, async ({ page, request }) => {
      const { plan, next, passTime, noLiveEditing } = await overRest(page, request);
      const failing = await savesFail(page, passTime);
      await clickInSidebar(page, next.title);
      await expect.poll(() => shownLines(page)).toEqual(['Another page']);
      const theirs = endingIn(' saved by somebody else', TEXT);
      await saveOverRest(request, plan, content(theirs));
      const refused = page.waitForResponse((answer) => SAVES.test(answer.url()) && answer.status() === 409);
      await failing.stop();
      if (live) await noLiveEditing.stop();
      await page.clock.runFor(20_000);
      await refused;
      await page.clock.runFor(60_000);
      await clickInSidebar(page, plan.title);
      await passTime(() => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(WITH_WORDS);
      await staysAs(request, plan, theirs);
      await page.getByRole('button', { name: 'Load their version' }).click();
      await expectLines(request, plan, [page], theirs);
    });
  }

  test('somebody else has changed the same line meanwhile, and the server does not answer: the person is asked', async ({ page, request }) => {
    const { plan, letThrough } = await wordsOnTheirWay(page, request);
    const theirs = endingIn(' saved by somebody else', TEXT);
    await saveOverRest(request, plan, content(theirs));
    await clickInSidebar(page, plan.title);
    await expect(loading(page)).toBeVisible();
    await page.clock.runFor(3_000);
    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual(WITH_WORDS);
    letThrough();
    await staysAs(request, plan, theirs);
  });
});

/** The answer to a save that came too late is in, and nothing of it is in the page. */
async function staysAs(request: APIRequestContext, plan: SafePage, lines: string[]): Promise<void> {
  // A save that got through would be there within a moment.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(await storedLines(request, plan)).toEqual(lines);
}

async function signInHere(page: Page, user: TestUser): Promise<void> {
  await page.getByPlaceholder('Email').fill(user.email);
  await page.getByPlaceholder('Password').fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test.describe('while the page is handed back to live editing', () => {
  /**
   * REST owns the page, ` and this` is typed at its end and not stored yet, and the text is frozen: the server has let the
   * browser in, and its document stays on its way. The time stands still.
   */
  async function frozen(
    page: Page,
    request: APIRequestContext,
    { text = TEXT as string[] | null, who = 'the owner' as Who | 'editor', words = ' and this', before = async (_plan: SafePage) => {}, meanwhile = async (_plan: SafePage, _other: TestUser): Promise<unknown> => null } = {},
  ) {
    const { plan, owner, other } = await pageOfTwo(request, text && content(text), ['Olive Owner', 'Ed Editor']);
    const person = who === 'the owner' ? owner : who === 'editor' ? other : await outsiderOf(request, [plan], 'Gwen Guest');
    await page.clock.install();
    const net = await Network.on(page);
    await openAs(page, person, plan);
    await expectEditable(page);
    await net.drop('no live editing');
    await expectFrozen(page);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await before(plan);
    const passTime = await stopTime(page);
    let asked = 0;
    let letIn = () => {};
    const through = new Promise<void>((resolve) => (letIn = resolve));
    await page.route(TICKET, async (route) => {
      asked += 1;
      await holdRequest(page, route.request(), through);
      await route.fallback();
    });
    // The next try waits for its ticket, so none is on its way that began before.
    await passTime(async () => asked > 0);
    net.restore();
    net.slow = [];
    if (words) await typeAtEnd(page, words);
    await meanwhile(plan, other);
    let saves = 0;
    page.on('request', (sent) => (saves += SAVES.test(sent.url()) && sent.method() !== 'GET' ? 1 : 0));
    letIn();
    await expectFrozen(page);
    /** The live document arrives after all. */
    const arrives = () => {
      for (const send of net.slow!.splice(0)) send();
      net.slow = null;
    };
    return { plan, net, owner, other, arrives, saves: () => saves };
  }

  test('closed: the words are stored', async ({ page, request }) => {
    const { plan } = await frozen(page, request);
    expect(await storedLines(request, plan)).toEqual(TEXT);
    await page.close();
    await expectLines(request, plan, [], WITH_WORDS);
  });

  test('refreshed: the words are stored, and on the page again', async ({ page, request }) => {
    const { plan, net } = await frozen(page, request);
    net.slow = null;
    await page.reload();
    await page.clock.resume();
    await expectLines(request, plan, [page], WITH_WORDS);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the browser keeps the page it closed: every word is there once, without a question', async ({ page, request }) => {
    const { plan, arrives } = await frozen(page, request);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect.poll(() => storedLines(request, plan)).toEqual(WITH_WORDS);
    arrives();
    await backLive(page);
    await expectLines(request, plan, [page], WITH_WORDS);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('closed, with the first words of a new page: they are stored', async ({ page, request }) => {
    const { plan } = await frozen(page, request, { text: null });
    await page.close();
    await expectLines(request, plan, [], [' and this']);
  });

  test('closed after an earlier save that never got through: the words are stored', async ({ page, request }) => {
    const { plan } = await frozen(page, request, {
      before: async () => {
        const hangs = await nextSaveHangs(page, 'never sent');
        await typeAtEnd(page, ', the first words');
        await passTimeUntil(page, hangs);
      },
    });
    await page.close();
    await expectLines(request, plan, [], [TEXT[0], `${TEXT[1]}, the first words and this`]);
  });

  test('closed, and somebody else saved the page meanwhile: their text stays as it is', async ({ page, request }) => {
    const { plan } = await frozen(page, request);
    const theirs = [...TEXT, 'saved by somebody else'];
    await saveOverRest(request, plan, content(theirs));
    await page.close();
    await staysAs(request, plan, theirs);
  });

  test('closed, and somebody else types on the page: every word of theirs stays, once', async ({ page, request, browser }) => {
    const { plan, other } = await frozen(page, request);
    const theirs = await (await browser.newContext()).newPage();
    const live = await Network.on(theirs);
    await openAs(theirs, other, plan);
    await untilOver(theirs, 'live');
    await typeAtEnd(theirs, ' from Ed');
    await expect.poll(() => live.edits).toBeGreaterThan(0);
    await page.close();
    await theirs.keyboard.type(', and on');
    await expectLines(request, plan, [theirs], [TEXT[0], `${TEXT[1]} from Ed, and on`]);
    await theirs.context().close();
  });

  test('closed, and the page has been locked meanwhile: it stays as it was', async ({ page, request }) => {
    const { plan, owner } = await frozen(page, request, { who: 'editor' });
    const locked = await request.patch(`/api/pages/${plan.id}`, { headers: authz(owner), data: { locked: true } });
    expect(locked.ok(), await locked.text()).toBeTruthy();
    await page.close();
    await staysAs(request, plan, TEXT);
  });

  /** ` AAA` was sent before the page is handed back, and no later save gets through until `stop`. It is stored or not. */
  async function unanswered(page: Page, request: APIRequestContext, stored: boolean, who: Who, meanwhile = async (_plan: SafePage): Promise<unknown> => null) {
    let failing!: Awaited<ReturnType<typeof failRequests>>;
    const opened = await frozen(page, request, {
      who,
      words: ' BBB',
      before: async (plan) => {
        failing = await failRequests(page, SAVES, 503, ['POST', 'PATCH']);
        if (stored) await saveBy(page, 'lost');
        await typeAtEnd(page, ' AAA');
        await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saving paused, retrying');
        expect(await storedLines(request, plan)).toEqual(stored ? endingIn(' AAA', TEXT) : TEXT);
      },
      meanwhile,
    });
    return { ...opened, stop: failing.stop };
  }

  for (const who of PEOPLE) {
    for (const stored of [true, false]) {
      test(`${who}: an earlier save ${stored ? 'was stored without an answer' : 'never got through'}: the page goes live with every word, and nobody is asked`, async ({ page, request }) => {
        const { plan, arrives } = await unanswered(page, request, stored, who);
        arrives();
        await backLive(page);
        await expectLines(request, plan, [page], endingIn(' AAA BBB', TEXT));
        await expect(page.getByText(CONFLICT)).toHaveCount(0);
      });
    }

    // The live document that arrives is the page as it was before both saves, and has no version that says why.
    test(`${who}: an earlier save was stored without an answer, and somebody else took its words out again: they stay out, and the person is asked`, async ({ page, request }) => {
      let answer = () => {};
      const through = new Promise<void>((resolve) => (answer = resolve));
      const { plan, arrives, stop } = await unanswered(page, request, true, who, async (plan) => {
        await saveOverRest(request, plan, content(TEXT));
        await page.route(READS, async (route) => {
          await holdRequest(page, route.request(), through);
          await route.fallback();
        });
      });
      answer();
      arrives();
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(endingIn(' AAA BBB', TEXT));
      await stop();
      await staysAs(request, plan, TEXT);
      await page.getByRole('button', { name: 'Load their version' }).click();
      await backLive(page);
      await expectLines(request, plan, [page], TEXT);
    });
  }

  test('closed after an earlier save that was stored without an answer: every word is stored', async ({ page, request }) => {
    let read!: ReturnType<Page['waitForResponse']>;
    const { plan, stop } = await unanswered(page, request, true, 'the owner', async () => (read = page.waitForResponse(READS), null));
    await (await read).finished();
    await page.evaluate(() => fetch('/')); // what was read is taken over by now
    await stop();
    await page.close();
    await expectLines(request, plan, [], endingIn(' AAA BBB', TEXT));
  });

  for (const answer of ['fails', 'gets no answer'] as const) {
    test(`an earlier save has no answer, and reading the page ${answer} as well: the person goes on typing, and the page goes live later`, async ({ page, request }) => {
      let reads = 0;
      let fails = true;
      let fail = () => {};
      const failed = new Promise<void>((resolve) => (fail = resolve));
      const { plan, arrives } = await unanswered(page, request, true, 'the owner', () =>
        page.route(READS, async (route) => {
          if (route.request().method() !== 'GET' || !fails) return route.fallback();
          reads += 1;
          await holdRequest(page, route.request(), failed);
          await route.fulfill({ status: 503, body: '{}' });
        }),
      );
      await expect.poll(() => reads).toBe(1);
      arrives();
      if (answer === 'fails') fail();
      else await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
      await expectEditable(page);
      expect(await editedOver(page)).toBe('REST');
      await typeAtEnd(page, ' CCC');
      fails = false;
      fail();
      await backLive(page);
      await expectLines(request, plan, [page], endingIn(' AAA BBB CCC', TEXT));
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  // More than a closed tab can send, so the words are saved as soon as the text is frozen.
  test('a page over 64 KB, closed: the words are stored', async ({ page, request }) => {
    const { plan } = await frozen(page, request, { text: OVER_64_KB });
    await page.close();
    await expectLines(request, plan, [], endingIn(' and this', OVER_64_KB));
  });

  for (const [what, text, words, saved] of [
    ['a page over 64 KB: the words are saved once, and the page goes live with them', OVER_64_KB, ' and this', 1],
    ['a page over 64 KB on which nothing was typed: it goes live, and nothing is saved', OVER_64_KB, '', 0],
    ['a smaller page: it goes live with the words, and nothing is saved, so nobody else has to start over', TEXT, ' and this', 0],
  ] as const) {
    test(what, async ({ page, request }) => {
      const { plan, arrives, saves } = await frozen(page, request, { text: [...text], words });
      if (saved) await expect.poll(() => storedLines(request, plan)).toEqual(endingIn(words, [...text]));
      arrives();
      await backLive(page);
      await typeAtEnd(page, ', and more');
      await passTimeUntil(page, async () => (await storedLines(request, plan))[1].endsWith(', and more'));
      await expectLines(request, plan, [page], endingIn(`${words}, and more`, [...text]));
      expect(saves()).toBe(saved);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  for (const stored of [true, false]) {
    test(`a page over 64 KB, and the save ${stored ? 'is stored, but its answer' : 'itself'} arrives when the page is live again: every word is there once`, async ({ page, request }) => {
      let letThrough = () => {};
      const through = new Promise<void>((resolve) => (letThrough = resolve));
      const { plan, arrives, saves } = await frozen(page, request, {
        text: OVER_64_KB,
        meanwhile: () =>
          page.route(SAVES, async (route) => {
            if (route.request().method() === 'GET') return route.fallback();
            const early = stored ? await route.fetch() : null;
            await holdRequest(page, route.request(), through);
            await (early ? route.fulfill({ response: early }) : route.fallback());
          }),
      });
      if (stored) await expect.poll(() => storedLines(request, plan)).toEqual(endingIn(' and this', OVER_64_KB));
      arrives();
      await backLive(page);
      const answered = page.waitForResponse((answer) => SAVES.test(answer.url()) && answer.request().method() !== 'GET');
      letThrough();
      expect((await answered).status()).toBe(stored ? 200 : 412); // by then this page itself is live
      await typeAtEnd(page, ', and more');
      await passTimeUntil(page, async () => (await storedLines(request, plan))[1].endsWith(', and more'));
      await expectLines(request, plan, [page], endingIn(' and this, and more', OVER_64_KB));
      expect(saves()).toBe(1);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  // A save that arrives after it would end the new live connection again, and everybody would start over twice.
  test('a page over 64 KB, and the save takes a moment: the page asks for its live document only after that, once', async ({ page, request }) => {
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    let connections = 0;
    const { plan, arrives, saves } = await frozen(page, request, {
      text: OVER_64_KB,
      meanwhile: async () => {
        page.on('request', (sent) => (connections += sent.url().endsWith('/api/collab/ticket') ? 1 : 0));
        await page.route(SAVES, async (route) => {
          if (route.request().method() !== 'GET') await holdRequest(page, route.request(), through);
          await route.fallback();
        });
      },
    });
    await expect.poll(saves).toBe(1);
    await staysAs(request, plan, OVER_64_KB);
    expect(connections).toBe(0);
    letThrough();
    arrives();
    await backLive(page);
    await expectLines(request, plan, [page], endingIn(' and this', OVER_64_KB));
    expect(connections).toBe(1);
  });

  // A larger page is saved over REST first, and that save goes on from a page that is not there any more.
  for (const [what, text, theirs, then] of [
    ['a page over 64 KB, and somebody else saved the same line meanwhile: their text stays as it is, and the person is asked', OVER_64_KB, endingIn(' saved by somebody else', OVER_64_KB), 'asked'],
    ['a page over 64 KB, and somebody else saved it meanwhile with one more line: both are on the page', OVER_64_KB, [...OVER_64_KB, 'saved by somebody else'], 'both'],
    ['a smaller page, and somebody else saved it meanwhile with one more line: both are on the page', TEXT, [...TEXT, 'saved by somebody else'], 'both'],
  ] as const) {
    test(what, async ({ page, request }) => {
      let letThrough = () => {};
      const through = new Promise<void>((resolve) => (letThrough = resolve));
      const { plan, arrives } = await frozen(page, request, {
        text: [...text],
        meanwhile: async (plan) => {
          await saveOverRest(request, plan, content([...theirs]));
          // Refused at once otherwise, and the person is asked before anybody can see that the page was frozen.
          await page.route(SAVES, async (route) => {
            if (route.request().method() !== 'GET') await holdRequest(page, route.request(), through);
            await route.fallback();
          });
        },
      });
      letThrough();
      arrives();
      if (then === 'both') {
        await backLive(page);
        await expectLines(request, plan, [page], [...endingIn(' and this', [...text]), 'saved by somebody else']);
        return expect(page.getByText(CONFLICT)).toHaveCount(0);
      }
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      await expectEditable(page);
      expect(await shownLines(page)).toEqual(endingIn(' and this', [...text]));
      await staysAs(request, plan, [...theirs]);
    });
  }

  // 60 KB is where a closed tab no longer sends the words itself (late-saves.ts).
  for (const [what, letters, saved] of [['just under', 60_400, 0], ['just over', 61_600, 1]] as const) {
    test(`a page ${what} 60 KB, closed: the words are stored`, async ({ page, request }) => {
      const text = [TEXT[0], 'x'.repeat(letters)];
      const { plan, saves } = await frozen(page, request, { text });
      expect(saves()).toBe(saved);
      await page.close();
      await expectLines(request, plan, [], endingIn(' and this', text));
    });
  }

  for (const who of PEOPLE) {
    for (const [what, text, saved] of [['a page over 64 KB', OVER_64_KB, 1], ['a smaller page', TEXT, 0]] as const) {
      test(`${what} on which two others are typing, and ${who} comes back: nobody is interrupted or asked, and no word is lost`, async ({ page, request, browser }) => {
        const typed = Array.from({ length: 60 }, (_, i) => ` w${i}`).join('');
        const others: Page[] = [];
        let typing: Promise<unknown> = Promise.resolve();
        const answers: number[] = [];
        page.on('response', (answer) => void (SAVES.test(answer.url()) && answer.request().method() !== 'GET' && answers.push(answer.status())));
        const { plan, arrives, saves } = await frozen(page, request, {
          who,
          text: ['One', 'Two', ...text],
          meanwhile: async (plan, other) => {
            for (const line of ['One', 'Two']) {
              const theirs = await (await browser.newContext()).newPage();
              others.push(theirs);
              await openAs(theirs, other, plan);
              await untilOver(theirs, 'live');
              await theirs.getByText(line, { exact: true }).click();
              await theirs.keyboard.press('End');
            }
            typing = Promise.all(others.map((theirs) => theirs.keyboard.type(typed, { delay: 15 })));
            await expect.poll(async () => (await shownLines(others[0])).slice(0, 2).every((line) => line.includes(' w1'))).toBe(true);
          },
        });
        await expect.poll(() => answers).toEqual(saved ? [412] : []);
        arrives();
        await backLive(page);
        await typing;
        await expectLines(request, plan, [page, ...others], [`One${typed}`, `Two${typed}`, ...endingIn(' and this', [...text])]);
        for (const one of [page, ...others]) {
          await expect(one.getByText(CONFLICT)).toHaveCount(0);
          expect(await editedOver(one)).toBe('live');
        }
        expect(saves()).toBe(saved);
        for (const theirs of others) await theirs.context().close();
      });
    }
  }

  /** Somebody else is live on the page, and does this there before the page comes back. */
  const live = (browser: Browser, does: (theirs: Page) => Promise<unknown>, shows: string[]) => {
    const beside = {
      page: null as unknown as Page,
      meanwhile: async (plan: SafePage, other: TestUser) => {
        beside.page = await (await browser.newContext()).newPage();
        await openAs(beside.page, other, plan);
        await untilOver(beside.page, 'live');
        await does(beside.page);
        await expect.poll(() => storedLines(beside.page.request, plan)).toEqual(shows);
      },
    };
    return beside;
  };

  test('both have written new lines at the end of the page: all of them stay, and undo takes back nothing of the others', async ({ page, request, browser }) => {
    const theirs = [...TEXT, 'Milk from Ed', 'Bread from Ed'];
    const beside = live(browser, async (other) => (await typeLine(other, 'Milk from Ed'), typeLine(other, 'Bread from Ed')), theirs);
    const { plan, arrives } = await frozen(page, request, {
      words: '',
      meanwhile: async (plan, other) => {
        await typeLine(page, 'Milk from Olive');
        await beside.meanwhile(plan, other);
      },
    });
    arrives();
    await backLive(page);
    const both = [...theirs, 'Milk from Olive'];
    await expectLines(request, plan, [page, beside.page], both);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    // Undo reaches back to where the page came back, and no further.
    const undo = async () => {
      for (let i = 0; i < 3; i++) await page.keyboard.press('ControlOrMeta+z');
    };
    await undo();
    expect(await shownLines(page)).toEqual(both);
    await typeAtEnd(page, ' and Eggs');
    await undo();
    await page.clock.runFor(1_000);
    await expectLines(request, plan, [page, beside.page], both);
    await beside.page.context().close();
  });

  test('somebody else has written in the same line: theirs stays on the page, and the person is asked', async ({ page, request, browser }) => {
    const beside = live(browser, (other) => typeAtEnd(other, ' from Ed'), endingIn(' from Ed', TEXT));
    const { plan, arrives } = await frozen(page, request, { meanwhile: beside.meanwhile });
    arrives();
    await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
    expect(await shownLines(page)).toEqual(WITH_WORDS);
    await expectLines(request, plan, [beside.page], endingIn(' from Ed', TEXT));
    await expect(beside.page.getByText(CONFLICT)).toHaveCount(0);
    await beside.page.context().close();
  });

  // The page is saved when the text is frozen, and refused because somebody else is live: that try does not count. Another
  // one of the same words does, when it had no answer. Here that one was stored, and somebody else took the words out again.
  // They must not come back unasked.
  for (const when of ['before', 'meanwhile'] as const) {
    test(`a page over 60 KB, not saved because somebody else is live, and another try ${when} has no answer: the person is asked`, async ({ page, request, browser }) => {
      // A closed tab can still send this much, see above.
      const text = [TEXT[0], 'x'.repeat(61_600)];
      const words = endingIn(' and this', text);
      const isTry = (route: Route) => route.request().method() !== 'GET';
      const isAlone = (route: Route) => route.request().headers()['x-only-if-alone'] === '1';
      let refused = 0;
      let answer = () => {};
      const through = new Promise<void>((resolve) => (answer = resolve));
      const lost = async () => {
        // Stored, but the browser does not hear of it. An ordinary save asks as well that nobody is interrupted. Once somebody
        // else is live, only the one while the text is frozen is still sent like that, and it is refused below.
        await page.route(SAVES, async (route) => {
          if (!isTry(route) || (when === 'meanwhile' && isAlone(route))) return route.fallback();
          await route.fetch();
          await route.abort('connectionreset');
        });
      };
      const beside = live(browser, async () => {}, when === 'before' ? words : text);
      const { plan, arrives } = await frozen(page, request, {
        text,
        words: when === 'before' ? '' : ' and this',
        before: async (plan) => {
          if (when === 'meanwhile') return;
          await lost();
          await typeAtEnd(page, ' and this');
          await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saving paused, retrying');
          expect(await storedLines(request, plan)).toEqual(words);
        },
        meanwhile: async (plan, other) => {
          await beside.meanwhile(plan, other);
          await page.route(SAVES, async (route) => {
            if (!isTry(route) || !isAlone(route)) return route.fallback();
            const answered = await route.fetch();
            refused += answered.status() === 412 ? 1 : 0;
            await through;
            await route.fulfill({ response: answered });
          });
        },
      });
      await expect.poll(() => refused).toBe(1);
      if (when === 'meanwhile') {
        await lost();
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        await expect.poll(() => storedLines(request, plan)).toEqual(words);
      }
      await saveOverRest(request, plan, content(text));
      answer();
      arrives();
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(words);
      await staysAs(request, plan, text);
      await beside.page.context().close();
    });
  }

  for (const who of PEOPLE) {
    test(`a page over 64 KB on which somebody else is live, and ${who} comes back and closes the tab at once: the words are in the history`, async ({ page, request, browser }) => {
      const theirs = await (await browser.newContext()).newPage();
      const answers: number[] = [];
      page.on('response', (answer) => void (SAVES.test(answer.url()) && answer.request().method() !== 'GET' && answers.push(answer.status())));
      const { plan } = await frozen(page, request, {
        who,
        text: OVER_64_KB,
        meanwhile: async (plan, other) => {
          await openAs(theirs, other, plan);
          await untilOver(theirs, 'live');
        },
      });
      await expect.poll(() => answers).toEqual([412]);
      await page.close();
      const at = `/api/pages/${plan.id}/versions`;
      const { items } = (await (await request.get(at, { headers: authz(plan.owner) })).json()) as { items: Array<{ id: string }> };
      expect(await (await request.get(`${at}/${items[0].id}`, { headers: authz(plan.owner) })).text()).toContain('lorem ipsum and this');
      expect(await editedOver(theirs)).toBe('live');
      await staysAs(request, plan, OVER_64_KB);
      await theirs.context().close();
    });
  }

  test('a page over 64 KB that the same person has open in another tab: that tab is not interrupted, and gets the words', async ({ page, request, browser }) => {
    const tab = await (await browser.newContext()).newPage();
    let reloads = 0;
    const { plan, arrives } = await frozen(page, request, {
      text: OVER_64_KB,
      who: 'editor',
      meanwhile: async (plan, other) => {
        await openAs(tab, other, plan);
        await untilOver(tab, 'live');
        tab.on('websocket', () => (reloads += 1));
      },
    });
    arrives();
    await backLive(page);
    await expectLines(request, plan, [page, tab], endingIn(' and this', OVER_64_KB));
    expect(reloads).toBe(0);
    await tab.context().close();
  });

  test('a page over 64 KB, not saved because somebody else is live, and closed: the browser asks, and whoever stays goes live with them', async ({ page, request }) => {
    const saves: Array<string | undefined> = [];
    const { plan, arrives } = await frozen(page, request, {
      text: OVER_64_KB,
      meanwhile: () =>
        page.route(SAVES, async (route) => {
          if (route.request().method() === 'GET') return route.fallback();
          saves.push(route.request().headers()['x-only-if-alone']);
          await route.fulfill({ status: 412, json: { error: 'somebody else is editing this page live, so nothing was changed' } });
        }),
    });
    await expect.poll(() => saves).toEqual(['1']);
    expect(await asksBefore(page, (one) => one.close({ runBeforeUnload: true }))).toBe(true);
    arrives();
    await backLive(page);
    await expectLines(request, plan, [page], endingIn(' and this', OVER_64_KB));
    // Nobody has to start over for words that are about to arrive.
    expect(saves).toEqual(['1', '1']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('a page over 64 KB, not saved because somebody else is live, and live editing fails again: the words are saved within half a minute', async ({ page, request }) => {
    let refused = 0;
    let isSent = false;
    const { plan, net } = await frozen(page, request, {
      text: OVER_64_KB,
      meanwhile: () =>
        page.route(SAVES, async (route) => {
          if (route.request().method() === 'GET') return route.fallback();
          if (!route.request().headers()['x-only-if-alone']) {
            isSent = true;
            return route.fallback();
          }
          refused += 1;
          await route.fulfill({ status: 412, json: { error: 'somebody else is editing this page live, so nothing was changed' } });
        }),
    });
    await expect.poll(() => refused).toBe(1);
    await net.drop('no live editing');
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true' && refused > 1);
    // The words are only on this screen so far.
    await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
    expect(isSent).toBe(false);
    await passTimeUntil(page, async () => isSent);
    await expectLines(request, plan, [page], endingIn(' and this', OVER_64_KB));
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });
});

/** Leaves the page, and stays if the browser asks. Whether it asked. */
async function asksBefore(page: Page, leave: (page: Page) => Promise<unknown>): Promise<boolean> {
  const asked = new Promise<boolean>((resolve) => {
    page.once('dialog', (dialog) => void dialog.dismiss().then(() => resolve(dialog.type() === 'beforeunload')));
    page.once('close', () => resolve(false));
    page.once('framenavigated', () => resolve(false));
  });
  await leave(page);
  return asked;
}

// Beside somebody who is live, words over REST wait up to half a minute, so that nobody has to start over for them. They are not
// on the page until then, and what is sent when the tab goes is refused once the others have typed.
test.describe('words wait because somebody else is live', () => {
  const close = (page: Page): Promise<unknown> => page.close({ runBeforeUnload: true });
  // The page is gone before it can answer.
  const reload = (page: Page): Promise<unknown> => page.evaluate(() => location.reload()).catch(() => {});

  /** Ann has the page over REST, and Bob live. Ann types. Her time stands still. */
  async function annTypes(page: Page, browser: Browser, request: APIRequestContext, text = TEXT, before = async (_ann: TestUser) => {}) {
    const { plan, owner: ann, other: bob } = await pageOfTwo(request, content(text), ['Ann Owner', 'Bob Editor']);
    await before(ann);
    const context = await browser.newContext();
    const theirs = await context.newPage();
    await page.clock.install();
    await failRequests(page, TICKET, 404);
    await Promise.all([openAs(page, ann, plan), openAs(theirs, bob, plan)]);
    await expectEditable(page);
    await untilOver(theirs, 'live');
    const passTime = await stopTime(page);
    await typeAtEnd(page, ' and this');
    const waits = () => passTime(async () => (await saveStatus(page).textContent()) === 'Saving paused, retrying');
    /** It does not take half a minute any more. */
    const storedAtOnce = async (text: string[]) => expect(await passTime(async () => (await storedLines(request, plan)).join() === text.join())).toBeLessThanOrEqual(1_000);
    return { plan, theirs, waits, storedAtOnce, over: () => context.close() };
  }

  for (const [what, text, bobTypes] of [
    ['somebody else has typed since', TEXT, true],
    ['a page over 64 KB, and somebody else only looks at it', OVER_64_KB, false],
  ] as const) {
    for (const [how, leave] of [['closed', close], ['refreshed', reload]] as const) {
      test(`${how}, ${what}: the browser asks, and whoever stays has the words on the page and is not asked again`, async ({ page, browser, request }) => {
        const { plan, theirs, waits, storedAtOnce, over } = await annTypes(page, browser, request, [...text]);
        await waits();
        const byBob = bobTypes ? ['by Bob'] : [];
        for (const words of byBob) await typeLine(theirs, words);
        await expectLines(request, plan, [theirs], [...text, ...byBob]);
        expect(await asksBefore(page, leave)).toBe(true);
        await storedAtOnce([...endingIn(' and this', [...text]), ...byBob]);
        await expect(saveStatus(page)).toHaveText('Saved');
        await expectLines(request, plan, [page, theirs], [...endingIn(' and this', [...text]), ...byBob]);
        await expect(page.getByText(CONFLICT)).toHaveCount(0);
        expect(await asksBefore(page, leave)).toBe(false);
        await over();
      });
    }
  }

  test('a page over 64 KB, closed all the same: the words were sent before the question', async ({ page, browser, request }) => {
    const { plan, theirs, waits, over } = await annTypes(page, browser, request, OVER_64_KB);
    await waits();
    const gone = page.waitForEvent('close');
    page.once('dialog', async (dialog) => {
      await expectLines(request, plan, [], endingIn(' and this', OVER_64_KB));
      await dialog.accept();
    });
    await close(page);
    await gone;
    await expectLines(request, plan, [theirs], endingIn(' and this', OVER_64_KB));
    await over();
  });

  test('closed right after the last word: the browser does not ask, and they are stored', async ({ page, browser, request }) => {
    const { plan, theirs, over } = await annTypes(page, browser, request);
    expect(await asksBefore(page, close)).toBe(false);
    await expectLines(request, plan, [theirs], WITH_WORDS);
    await over();
  });

  test('closed when the words are taken out again: the browser does not ask', async ({ page, browser, request }) => {
    const { plan, theirs, waits, over } = await annTypes(page, browser, request);
    await waits();
    for (const _letter of ' and this') await page.keyboard.press('Backspace');
    expect(await shownLines(page)).toEqual(TEXT);
    expect(await asksBefore(page, close)).toBe(false);
    await expectLines(request, plan, [theirs], TEXT);
    await over();
  });

  for (const [what, act, done] of [
    ['"Log out"', (page: Page) => chooseWorkspaceMenuItem(page, 'Log out'), (page: Page) => page.getByPlaceholder('Email')],
    ['an invite is accepted, and Jotbury opens the other workspace', async (page: Page) => {
      await page.getByRole('button', { name: /^Notifications/ }).click();
      await page.getByRole('group', { name: 'Invite' }).getByRole('button', { name: 'Accept' }).click();
    }, (page: Page) => page.getByRole('button', { name: 'Notifications', exact: true })],
  ] as const) {
    test(`${what}: they are stored first, and the browser does not ask`, async ({ page, browser, request }) => {
      const { plan, theirs, waits, storedAtOnce, over } = await annTypes(page, browser, request, TEXT, async (ann) => {
        const headers = authz(await newUser(request, 'Ines Inviter'));
        const [{ id }] = (await (await request.get('/api/workspaces', { headers })).json()) as Array<{ id: string }>;
        const invited = await request.post(`/api/workspaces/${id}/invites`, { headers, data: { email: ann.email, role: 'editor' } });
        expect(invited.ok(), await invited.text()).toBeTruthy();
      });
      await waits();
      await typeLine(theirs, 'by Bob');
      await expectLines(request, plan, [theirs], [...TEXT, 'by Bob']);
      let asked = 0;
      page.on('dialog', (dialog) => {
        asked += 1;
        void dialog.accept();
      });
      await act(page);
      await storedAtOnce([...WITH_WORDS, 'by Bob']);
      await expect(done(page)).toBeVisible();
      expect(asked).toBe(0);
      await expectLines(request, plan, [theirs], [...WITH_WORDS, 'by Bob']);
      await over();
    });
  }
});

test.describe('"Log out"', () => {
  const signedOut = (page: Page) => expect(page.getByPlaceholder('Email')).toBeVisible();
  /** A guest has no menu for it. */
  async function logOut(page: Page): Promise<void> {
    const guest = page.getByRole('button', { name: 'Sign out', exact: true });
    await ((await guest.count()) > 0 ? guest.click() : chooseWorkspaceMenuItem(page, 'Log out'));
  }

  test('right after the last word, without live editing: it is stored first', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await signedOut(page);
    expect(await storedLines(request, plan)).toEqual(WITH_WORDS);
  });

  test('right after the last word, with live editing over a slow line: it is stored first', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const net = await Network.on(page);
    await openAs(page, owner, plan);
    await expectEditable(page);
    net.late = 500;
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await signedOut(page);
    expect(await storedLines(request, plan)).toEqual(WITH_WORDS);
  });

  test('what is typed after the click is stored as well, as long as the server answers', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    let sent = 0;
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    await page.route(SAVES, async (route) => {
      sent += 1;
      await holdRequest(page, route.request(), through);
      await route.fallback();
    });
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect.poll(() => sent).toBe(1);
    await typeAtEnd(page, ', and more');
    letThrough();
    await signedOut(page);
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} and this, and more`]);
  });

  test('what is typed after the click with live editing over a slow line is stored as well', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const net = await Network.on(page);
    await openAs(page, owner, plan);
    await untilOver(page, 'live');
    net.late = 1_000;
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await typeAtEnd(page, ', and more');
    await signedOut(page);
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} and this, and more`]);
  });

  test('on another page, while words of the one before still wait: they are stored first', async ({ page, request }) => {
    const { plan, next, passTime } = await overRest(page, request);
    const failing = await savesFail(page, passTime);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await failing.stop();
    await chooseWorkspaceMenuItem(page, 'Log out');
    await signedOut(page);
    expect(await storedLines(request, plan)).toEqual(WITH_WORDS);
  });

  test('right after a new title: it is stored first', async ({ page, request }) => {
    const { plan, owner } = await overRest(page, request);
    let sent = 0;
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    await page.route(`**/api/pages/${plan.id}`, async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      sent += 1;
      await holdRequest(page, route.request(), through);
      await route.fallback();
    });
    await page.getByLabel('Page title').fill('A new title');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect.poll(() => sent).toBe(1);
    await expect(page.getByPlaceholder('Email')).toHaveCount(0);
    letThrough();
    await signedOut(page);
    const stored = (await (await request.get(`/api/pages/${plan.id}`, { headers: authz(owner) })).json()) as { title: string };
    expect(stored.title).toBe('A new title');
  });

  test('when nothing was typed, the page is not read again for it', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await expectEditable(page);
    let reads = 0;
    page.on('request', (asked) => void (READS.test(asked.url()) && reads++));
    await chooseWorkspaceMenuItem(page, 'Log out');
    await signedOut(page);
    expect(reads).toBe(0);
  });

  test('the server gives no answer: the person is signed out after three seconds, however often they click', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    let sent = 0;
    await page.route(SAVES, () => void sent++); // never answered
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect.poll(() => sent).toBe(1);
    await page.clock.runFor(2_900);
    await expect(page.getByPlaceholder('Email')).toHaveCount(0);
    await chooseWorkspaceMenuItem(page, 'Log out');
    await page.clock.runFor(200);
    await signedOut(page);
    expect(await storedLines(request, plan)).toEqual(TEXT);
  });

  for (const where of ['on the page', 'on another page'] as const) {
    test(`words that wait behind a save without an answer, ${where}: never sent in the name of the next person`, async ({ page, request }) => {
      const { plan, next } = await overRest(page, request);
      const colleague = await memberOf(request, plan, 'editor', 'Cleo Second');
      const saves: string[] = [];
      let fail = async () => {};
      await page.route(SAVES, async (route) => {
        saves.push((await route.request().headerValue('authorization')) ?? 'nobody');
        if (saves.length === 1) fail = () => route.abort('internetdisconnected');
        else await route.fallback();
      });
      await typeAtEnd(page, ' and this');
      await page.clock.runFor(1_000);
      await expect.poll(() => saves.length).toBe(1);
      await typeAtEnd(page, ', and more');
      await page.clock.runFor(1_000);
      if (where === 'on another page') {
        await clickInSidebar(page, next.title);
        await expect.poll(() => shownLines(page)).toEqual(['Another page']);
      }
      await chooseWorkspaceMenuItem(page, 'Log out');
      await page.clock.runFor(3_000);
      await signInHere(page, colleague);
      await clickInSidebar(page, plan.title);
      await expect.poll(() => shownLines(page)).toEqual(TEXT);
      await fail();
      await page.clock.runFor(60_000);
      await staysAs(request, plan, TEXT);
      expect(saves).toHaveLength(1);
    });
  }

  /** "Log out" waits for a save that is never answered, and the browser ends the tab. The time is the real one: a tab that starts anew has a clock of its own. */
  async function ended(page: Page, request: APIRequestContext, who: Who) {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const person = who === 'the owner' ? owner : await outsiderOf(request, [plan], 'Gwen Guest');
    await failRequests(page, TICKET, 404);
    await openAs(page, person, plan);
    await expectEditable(page);
    const session = (await readSession(page))!;
    let sent = 0;
    await page.route(SAVES, () => void sent++);
    await typeAtEnd(page, ' and this');
    const told = page.waitForResponse('**/api/auth/logout', { timeout: 1_000 }).catch(() => null); // sent at the click
    const clicked = Date.now();
    await logOut(page);
    await told;
    await expect.poll(() => sent).toBe(1);
    const [beside, later] = [await anotherTab(page), await anotherTab(page)];
    const crashed = page.waitForEvent('crash');
    void (await page.context().newCDPSession(page)).send('Page.crash').catch(() => {});
    await crashed;
    return { plan, person, session, clicked, beside, later };
  }

  for (const who of PEOPLE) {
    test(`${who}: the browser ends the tab before the answer of the server: the session is over three seconds after the click`, async ({ page, request }) => {
      const { plan, person, session, clicked, beside, later } = await ended(page, request, who);
      await beside.goto('/'); // the time is not over yet
      await signedOut(beside);
      await expect.poll(() => Date.now() - clicked).toBeGreaterThan(3_000);
      await later.goto('/');
      await signedOut(later);
      expect(await readSession(later)).toBeNull();
      const renewed = await request.post('/api/auth/refresh', { data: { refreshToken: session.refresh } });
      expect(renewed.status(), 'over on the server as well').toBe(401);
      // The next session is another one.
      await signInHere(later, person);
      await expect(later.getByPlaceholder('Email')).toHaveCount(0);
      await later.reload();
      await clickInSidebar(later, plan.title);
      await expect.poll(() => shownLines(later)).toEqual(TEXT);
    });

    // Chrome, killed 300 ms after the click, has nothing of it on its disk: started again, it still has the session.
    test(`${who}: the browser is killed and has kept nothing of the click: the session is over all the same`, async ({ page, request }) => {
      const { session, clicked, later } = await ended(page, request, who);
      const answer = async () => (await request.get('/api/auth/me', { headers: { authorization: `Bearer ${session.access}` } })).status();
      expect(await answer(), 'what is open can still be stored').toBe(200);
      await expect.poll(answer, 'nobody has opened Jotbury again').toBe(401);
      expect(Date.now() - clicked).toBeGreaterThan(2_900);

      await later.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<p>nothing</p>' }));
      await later.goto('/');
      await later.evaluate((pair) => (localStorage.clear(), localStorage.setItem('jotbury.session', JSON.stringify(pair))), session);
      await later.unroute('**/*');
      await later.goto('/');
      await signedOut(later);
    });
  }

  test('the storage of the browser is full: the words are stored, and the session is over here and on the server', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    const session = (await readSession(page))!;
    await typeAtEnd(page, ' and this');
    const full = await page.evaluate(() => {
      let key = 0;
      for (let size = 1 << 22; size >= 1; ) {
        try {
          localStorage.setItem(`full-${key}`, 'x'.repeat(size));
          key += 1;
        } catch {
          size = Math.floor(size / 2);
        }
      }
      try {
        localStorage.setItem('one-more', 'x');
        return false;
      } catch (error) {
        return (error as Error).name;
      }
    });
    expect(full).toBe('QuotaExceededError');
    await logOut(page);
    await signedOut(page);
    expect(await readSession(page)).toBeNull();
    await expect.poll(() => storedLines(request, plan)).toEqual(WITH_WORDS);
    const answer = async () => (await request.get('/api/auth/me', { headers: { authorization: `Bearer ${session.access}` } })).status();
    await expect.poll(answer).toBe(401);
    await page.reload();
    await signedOut(page);
  });

  test('another tab is opened while "Log out" still waits: the words are stored, and nobody is signed in there either', async ({ page, request }) => {
    const { plan } = await overRest(page, request);
    let sent = 0;
    let letThrough = () => {};
    const through = new Promise<void>((resolve) => (letThrough = resolve));
    await page.route(SAVES, async (route) => {
      sent += 1;
      await holdRequest(page, route.request(), through);
      await route.fallback();
    });
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect.poll(() => sent).toBe(1);
    const next = await anotherTab(page);
    await next.goto('/');
    await expect(next.getByRole('button', { name: 'Compose' })).toBeVisible();
    letThrough();
    await signedOut(page);
    await signedOut(next);
    expect(await storedLines(request, plan)).toEqual(WITH_WORDS);
  });

  test('the tab is closed before the answer of the server: the session has ended all the same', async ({ page, request }) => {
    await overRest(page, request);
    let sent = 0;
    await page.route(SAVES, () => void sent++); // never answered
    await typeAtEnd(page, ' and this');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect.poll(() => sent).toBe(1);
    const next = await anotherTab(page);
    await page.close();
    await next.goto('/');
    await signedOut(next);
  });
});
