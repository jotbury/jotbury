import type { APIRequestContext, Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { loginViaUi, newUser, serverHasGuests } from '../helpers.ts';
import {
  addRefused, authz, bodyOf, clickInSidebar, expectEditable, expectFrozen, expectLines, failRequests, guestOf, line, memberOf, Network,
  newSafePage, openAs, backLive, pageOfTwo, passTimeUntil, putCaret, READS, removeLines, SAVES, saveOverRest, saveStatus, shownLines, stopTime, storedDoc, storedLines, TICKET, typeAtEnd, typeLine,
  untilOver,
} from './live-page.ts';

// Pages were emptied in normal use (found 2026-12-22): after a refused edit, or when a page could not be read, the app
// saved an empty editor over the text. Each test here is a row of the table above PageEditor (apps/web/src/Editor.tsx)
// and ends by comparing every line on the screen and in the database: nothing lost, nothing twice.

const TEXT = ['Keep this text', 'And this line'];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);
const endingIn = (words: string, [first, last]: string[]) => [first, last + words];

test.describe('opening', () => {
  for (const [what, status] of [['the network is down', 0], ['the server answers 429', 429], ['the server answers 500', 500]] as const) {
    test(`a page that cannot be read (${what}) is not shown as an empty page, and opens once it can be read`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      await loginViaUi(page, owner);
      const failing = [await failRequests(page, '**/api/auth/me', status), await failRequests(page, READS, status), await failRequests(page, TICKET, status)];
      await clickInSidebar(page, plan.title);

      await expect(saveStatus(page)).toHaveText('Reconnecting…');
      await expectFrozen(page);
      await expect(page.locator('.empty-chips')).toHaveCount(0);
      // Tried again, and still nothing is written into the page: what is typed waits for its text.
      const reads = failing[1].count();
      await expect.poll(failing[1].count).toBeGreaterThan(reads);
      await expectFrozen(page);
      await bodyOf(page).click();
      await page.keyboard.type('typed before it opened. ');
      expect(await shownLines(page)).toEqual([]);
      expect(await storedLines(request, plan)).toEqual(TEXT);

      for (const one of failing) await one.stop();
      await typeLine(page, 'typed after it opened');
      await expectLines(request, plan, [page], [`typed before it opened. ${TEXT[0]}`, TEXT[1], 'typed after it opened']);
    });
  }

  test('the account cannot be read after signing in: the page opens, and live editing starts once it can', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await page.clock.install();
    const account = await failRequests(page, '**/api/auth/me', 500);
    await loginViaUi(page, owner);
    await clickInSidebar(page, plan.title);
    await passTimeUntil(page, async () => (await bodyOf(page).textContent()) === TEXT.join('') && account.count() > 1);
    await account.stop();
    await backLive(page);
    await typeLine(page, 'typed live');
    await page.clock.runFor(1000);
    await expectLines(request, plan, [page], [...TEXT, 'typed live']);
  });

  test('a page that cannot be read opens over REST when live editing is off', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await loginViaUi(page, owner);
    await failRequests(page, TICKET, 404);
    const reads = await failRequests(page, READS, 429);
    await clickInSidebar(page, plan.title);
    await expect(saveStatus(page)).toHaveText('Reconnecting…');
    await expectFrozen(page);
    await reads.stop();
    await typeLine(page, 'typed over REST');
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
  });

  test('a page that opens over REST and is only read does not say that it is being saved', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await page.clock.install();
    await failRequests(page, TICKET, 404);
    let saves = 0;
    page.on('request', (sent) => (saves += SAVES.test(sent.url()) && sent.method() !== 'GET' ? 1 : 0));
    await openAs(page, owner, plan);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await expect(saveStatus(page)).toHaveText('');
    await page.clock.runFor(2_000);
    await expect(saveStatus(page)).toHaveText('');
    expect(saves).toBe(0);
    expect(await shownLines(page)).toEqual(TEXT);
  });

  test('a slow read does not hold up live editing', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await loginViaUi(page, owner);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(READS, async (route) => {
      await held;
      await route.fallback();
    });
    await clickInSidebar(page, plan.title);
    await typeLine(page, 'typed before the read was answered');
    release();
    await expectLines(request, plan, [page], [...TEXT, 'typed before the read was answered']);
  });

  test('an empty page that someone else fills over REST during a short drop shows their words, once', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, null);
    const net = await Network.on(page);
    await openAs(page, owner, plan);
    await expectEditable(page);
    await net.drop();
    await expectFrozen(page);
    await saveOverRest(request, plan, content(['theirs']));
    net.restore();
    await expect.poll(() => shownLines(page)).toEqual(['theirs']);
    await typeLine(page, 'mine');
    await expectLines(request, plan, [page], ['theirs', 'mine']);
  });

  test('a page that really is empty offers the starter blocks, and can be emptied again', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, null);
    await openAs(page, owner, plan);
    await expectEditable(page);
    await expect(page.locator('.empty-chips')).toBeVisible();
    await typeAtEnd(page, 'first words');
    await expectLines(request, plan, [page], ['first words']);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expectLines(request, plan, [page], []);
  });
});

test.describe('refused', () => {
  test('a refused edit keeps the page and the words, also for a second person and a second tab', async ({ page, browser, request }) => {
    const { plan, owner, other } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Ed Editor']);
    const secondTab = await page.context().newPage();
    const elsewhere = await browser.newContext();
    const othersPage = await elsewhere.newPage();
    await page.clock.install();
    await openAs(page, owner, plan);
    await secondTab.goto('/');
    await clickInSidebar(secondTab, plan.title);
    await openAs(othersPage, other, plan);
    for (const screen of [page, secondTab, othersPage]) await expectEditable(screen);

    await addRefused(page, 'on a new line', 'refused words');
    await untilOver(page, 'REST');
    await typeLine(page, 'typed after the refusal');
    // Ed would have to start over for a save over REST, so it waits up to half a minute.
    await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('typed after the refusal'));
    await expectLines(request, plan, [page, othersPage], [...TEXT, 'refused words', 'typed after the refusal']);
    // What was refused is not stored either.
    expect(JSON.stringify(await storedDoc(request, plan))).not.toContain('madeUp');

    await typeLine(othersPage, 'typed by the other person');
    await expect.poll(() => storedLines(request, plan), { timeout: 10_000 }).toContain('typed by the other person');
    expect((await shownLines(secondTab)).slice(0, TEXT.length)).toEqual(TEXT);
    await elsewhere.close();
  });

  test('a link that the editor made by itself, right before the refusal, is kept', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await typeLine(page, 'https://example.com');
    await expectLines(request, plan, [page], [...TEXT, 'https://example.com']);
    // The space turns the address into a link, in a change that the editor adds to the typed one.
    await addRefused(page, 'behind the last line', ' ');
    await expect.poll(async () => JSON.stringify(await storedDoc(request, plan)), { timeout: 10_000 }).toContain('"href":"https://example.com"');
    await expect(bodyOf(page).locator('a')).toHaveText('https://example.com');
  });

  test('refused twice in a row', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await addRefused(page, 'on a new line', 'first refused');
    await addRefused(page, 'on a new line', 'second refused');
    await expectLines(request, plan, [page], [...TEXT, 'first refused', 'second refused']);
    await addRefused(page, 'on a new line', 'third refused');
    await expectLines(request, plan, [page], [...TEXT, 'first refused', 'second refused', 'third refused']);
  });

  test('told to start over before the page has arrived', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    let sessions = 0;
    await page.routeWebSocket(/\/api\/collab\//, (ws) => {
      const server = ws.connectToServer();
      sessions += 1;
      if (sessions > 1) return;
      // The first session lets the browser in and then, instead of the document, tells it to start over.
      server.onMessage((message) => {
        if (typeof message !== 'string') return;
        ws.send(message);
        ws.send(JSON.stringify({ type: 'reload', reason: 'invalid_document' }));
      });
    });
    await openAs(page, owner, plan);
    await expect.poll(() => sessions).toBe(2);
    await typeLine(page, 'typed in the second session');
    await expectLines(request, plan, [page], [...TEXT, 'typed in the second session']);
  });

  test('the connection drops before the page has arrived', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    let sessions = 0;
    await page.routeWebSocket(/\/api\/collab\//, (ws) => {
      const server = ws.connectToServer();
      sessions += 1;
      server.onMessage((message) => {
        // The document never comes: the session ends right after the browser was let in.
        if (typeof message === 'string') ws.send(message);
        else void ws.close({ code: 4000, reason: 'test: connection lost' });
      });
    });
    await openAs(page, owner, plan);
    // REST takes over after a few seconds of this, while live editing goes on trying.
    await expect.poll(() => shownLines(page), { timeout: 10_000 }).toEqual(TEXT);
    await typeLine(page, 'typed over REST');
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
    const before = sessions;
    await expect.poll(() => sessions, { timeout: 10_000 }).toBeGreaterThan(before);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
  });

  // Every try looks good for 10 s and then fails, and the next one begins within a second.
  for (const when of ['when the page is opened', 'after a drop', 'when REST gives the page back']) {
    test(`the server lets the browser in and then says nothing, ${when}: REST takes the page, and it can be typed in`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      const isEditable = async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true';
      const lines = [...TEXT];
      await page.clock.install();
      const net = await Network.on(page);
      if (when === 'when REST gives the page back') await net.drop('no live editing');
      else if (when === 'when the page is opened') await net.drop('live editing says nothing');
      await openAs(page, owner, plan);
      if (when === 'after a drop') await expectEditable(page);
      if (when === 'when REST gives the page back') {
        await passTimeUntil(page, isEditable);
        await typeLine(page, 'typed over REST before');
        lines.push('typed over REST before');
        await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('typed over REST before'));
      }
      await net.drop('live editing says nothing');
      const before = net.opened;
      const passTime = await stopTime(page);
      await passTime(async () => net.opened > before);
      await expectFrozen(page);
      expect(await passTime(isEditable)).toBeLessThan(12_000);
      await typeLine(page, 'typed over REST');
      await passTime(async () => (await storedLines(request, plan)).includes('typed over REST'));
      await expectLines(request, plan, [page], [...lines, 'typed over REST']);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('refused when the connection comes back', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const net = await Network.on(page);
    await openAs(page, owner, plan);
    await typeLine(page, 'typed before the drop');
    await net.drop();
    await expectFrozen(page);
    const suspended = await failRequests(page, TICKET, 403);
    net.restore();
    await typeLine(page, 'typed after it');
    expect(suspended.count()).toBeGreaterThan(0);
    await expectLines(request, plan, [page], [...TEXT, 'typed before the drop', 'typed after it']);
  });
});

test.describe('connection lost', () => {
  for (const seconds of [3, 60]) {
    for (const typing of [false, true]) {
      test(`offline for ${seconds} s ${typing ? 'while typing' : 'without typing'}: the text stays on the screen and nothing is lost or doubled`, async ({ page, request }) => {
        const owner = await newUser(request, 'Olive Owner');
        const plan = await newSafePage(request, owner, content(TEXT));
        await page.clock.install();
        const net = await Network.on(page);
        await openAs(page, owner, plan);
        await expectEditable(page);
        if (typing) await typeLine(page, 'typed as it dropped');
        await net.drop();
        const lines = typing ? [...TEXT, 'typed as it dropped'] : TEXT;

        await expect(saveStatus(page)).toHaveText('Reconnecting…');
        await expectFrozen(page);
        await page.clock.runFor(seconds * 1000);
        await expect(saveStatus(page)).toHaveText('Reconnecting…');
        await expectFrozen(page);
        expect(await shownLines(page)).toEqual(lines);

        net.restore();
        await backLive(page);
        await typeLine(page, 'typed when it was back');
        await expectLines(request, plan, [page], [...lines, 'typed when it was back']);
      });
    }

    test(`offline for ${seconds} s while someone else saves the page over REST: their text, once`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, owner, plan);
      await expectEditable(page);
      await net.drop();
      await expectFrozen(page);
      await saveOverRest(request, plan, content([...TEXT, 'added over REST']));
      await page.clock.runFor(seconds * 1000);
      net.restore();
      await backLive(page);
      expect(await shownLines(page)).toEqual([...TEXT, 'added over REST']);
      await typeLine(page, 'typed when it was back');
      await expectLines(request, plan, [page], [...TEXT, 'added over REST', 'typed when it was back']);
    });
  }

  for (const [seconds, choice] of [[3, 'Load their version'], [3, 'Keep mine'], [60, 'Load their version'], [60, 'Keep mine']] as const) {
    test(`both typed here and saved by someone else while offline for ${seconds} s: the person chooses (${choice})`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      await page.clock.install();
      const net = await Network.on(page);
      await openAs(page, owner, plan);
      await typeLine(page, 'mine');
      await net.drop();
      await saveOverRest(request, plan, content([...TEXT, 'theirs']));
      await page.clock.runFor(seconds * 1000);
      expect(await shownLines(page)).toEqual([...TEXT, 'mine']);
      net.restore();
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      // Nothing is overwritten on either side before the choice.
      await expectLines(request, plan, [], [...TEXT, 'theirs']);
      expect(await shownLines(page)).toEqual([...TEXT, 'mine']);
      await page.getByRole('button', { name: choice }).click();
      const chosen = [...TEXT, 'theirs', ...(choice === 'Keep mine' ? ['mine'] : [])];
      await expectLines(request, plan, [page], chosen);
      await backLive(page);
      await typeLine(page, 'typed after the choice');
      await expectLines(request, plan, [page], [...chosen, 'typed after the choice']);
    });
  }

  test('the server restarts while someone is typing', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const net = await Network.on(page);
    await openAs(page, owner, plan);
    await typeLine(page, 'typed before the restart');
    // Until REST wants to take over, which cannot read the page either.
    const reads = await failRequests(page, READS, 502);
    await net.drop('restarting');
    await expect(saveStatus(page)).toHaveText('Reconnecting…');
    await expect.poll(reads.count, { timeout: 10_000 }).toBeGreaterThan(1);
    expect(await shownLines(page)).toEqual([...TEXT, 'typed before the restart']);
    await reads.stop();
    net.restore();
    await untilOver(page, 'live');
    await typeLine(page, 'typed after the restart');
    await expectLines(request, plan, [page], [...TEXT, 'typed before the restart', 'typed after the restart']);
  });
});

test.describe('REST owns the page', () => {
  test.beforeEach(async ({ page }) => {
    await failRequests(page, TICKET, 404);
  });

  for (const status of [403, 429, 500, 503, 0]) {
    test(`a save that fails (${status || 'network'}) keeps the words on the screen, says so, and is tried again`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      const saves = await failRequests(page, SAVES, status, ['PATCH', 'POST']);
      await openAs(page, owner, plan);
      await typeLine(page, 'not saved yet');
      await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
      expect(await shownLines(page)).toEqual([...TEXT, 'not saved yet']);
      expect(await storedLines(request, plan)).toEqual(TEXT);
      const tries = saves.count();
      await expect.poll(saves.count).toBeGreaterThan(tries);
      await saves.stop();
      await expectLines(request, plan, [page], [...TEXT, 'not saved yet']);
      await expect(saveStatus(page)).toHaveText('Saved');
    });
  }

  test('someone else saved the same line first (409): the person chooses', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await expectEditable(page);
    await saveOverRest(request, plan, content(endingIn(' theirs', TEXT)));
    await typeAtEnd(page, ' mine');
    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual(endingIn(' mine', TEXT));
    expect(await storedLines(request, plan)).toEqual(endingIn(' theirs', TEXT));
    await page.getByRole('button', { name: 'Load their version' }).click();
    await expectLines(request, plan, [page], endingIn(' theirs', TEXT));
  });

  test('someone else saved meanwhile, and the person takes their own words out again before "Keep mine": the line of the other one stays', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await expectEditable(page);
    await saveOverRest(request, plan, content(endingIn(' theirs', TEXT)));
    await typeAtEnd(page, ' mine');
    await expect(page.getByText(CONFLICT)).toBeVisible();
    for (const _letter of ' mine') await page.keyboard.press('Backspace');
    expect(await shownLines(page)).toEqual(TEXT);
    await page.getByRole('button', { name: 'Keep mine' }).click();
    // Nothing of their own is left to keep.
    await expectLines(request, plan, [page], endingIn(' theirs', TEXT));
  });

  test('someone else wrote the first words of an empty page: they are not overwritten', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, null);
    await openAs(page, owner, plan);
    await expectEditable(page);
    await saveOverRest(request, plan, content(['theirs']));
    await typeAtEnd(page, 'mine');
    await expectLines(request, plan, [page], ['theirs', 'mine']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the version of the stored page is not known: nothing is saved until it is, and the words are stored then', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await failRequests(page, TICKET, 403);
    const withoutVersion = async (route: Route) => {
      const response = await route.fetch();
      const blocks = (await response.json()) as Array<{ version?: number }>;
      await route.fulfill({ response, json: blocks.map(({ version: _version, ...block }) => block) });
    };
    await page.route(READS, withoutVersion);
    const saves: Array<{ baseVersion?: number }> = [];
    page.on('request', (sent) => {
      // `x-keep-only` puts the words into the page history and never on the page, so it is not a save over it.
      if (!SAVES.test(sent.url()) || sent.method() === 'GET' || sent.headers()['x-keep-only']) return;
      saves.push(sent.postDataJSON() as { baseVersion?: number });
    });
    await openAs(page, owner, plan);
    await expectEditable(page);
    await typeLine(page, 'typed here');
    await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
    expect(await storedLines(request, plan)).toEqual(TEXT);
    expect(saves).toEqual([]);
    await page.unroute(READS, withoutVersion);
    await expectLines(request, plan, [page], [...TEXT, 'typed here']);
    expect(saves.map((save) => typeof save.baseVersion)).toEqual(saves.map(() => 'number'));
  });

  test('someone else saves while a failed save is being tried again: the words that wait are not replaced', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await page.clock.install();
    await openAs(page, owner, plan);
    await expectEditable(page);
    let saves = 0;
    // The first save fails, and the second one is never answered.
    await page.route(SAVES, async (route) => {
      saves += 1;
      if (saves === 1) await route.fulfill({ status: 500, json: { error: 'test' } });
    });
    await typeLine(page, 'mine');
    await passTimeUntil(page, async () => saves === 2);
    await saveOverRest(request, plan, content([...TEXT, 'theirs']));
    // The app looks for changes by others every 30 s.
    await page.clock.runFor(35_000);
    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual([...TEXT, 'mine']);
    expect(await storedLines(request, plan)).toEqual([...TEXT, 'theirs']);
  });

  test('typing starts while the change of somebody else is being fetched: both are on the page, and nobody is asked', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await page.clock.install();
    await openAs(page, owner, plan);
    await expectEditable(page);
    await saveOverRest(request, plan, content([...TEXT, 'theirs']));
    let fetched = () => {};
    const through = new Promise<void>((resolve) => (fetched = resolve));
    await page.route(READS, async (route) => {
      await through;
      await route.fallback();
    });
    const asked = page.waitForRequest(READS);
    // The app looks for changes by others every 30 s.
    await page.clock.runFor(35_000);
    await asked;
    await typeLine(page, 'mine');
    fetched();
    await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('mine'));
    await expectLines(request, plan, [page], [...TEXT, 'theirs', 'mine']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('"Load their version" fails: the question and the words stay, and it can be tried again', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await expectEditable(page);
    await saveOverRest(request, plan, content(endingIn(' theirs', TEXT)));
    await typeAtEnd(page, ' mine');
    await expect(page.getByText(CONFLICT)).toBeVisible();
    const reads = await failRequests(page, READS, 500);
    await page.getByRole('button', { name: 'Load their version' }).click();
    await expect(page.getByText('Could not load the latest version.')).toBeVisible();
    await expect(page.getByText(CONFLICT)).toBeVisible();
    expect(await shownLines(page)).toEqual(endingIn(' mine', TEXT));
    await reads.stop();
    await page.getByRole('button', { name: 'Load their version' }).click();
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await expectLines(request, plan, [page], endingIn(' theirs', TEXT));
  });

  test('typing goes on during a slow save: every word is stored, and nobody else is blamed', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await page.clock.install();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let saves = 0;
    await page.route(SAVES, async (route) => {
      saves += 1;
      const answer = await route.fetch();
      if (saves === 1) await held;
      await route.fulfill({ response: answer });
    });
    await openAs(page, owner, plan);
    await typeLine(page, 'first');
    await expect.poll(() => saves).toBe(1);
    await typeAtEnd(page, ' second');
    // The autosave of the second word falls due while the first is still under way.
    await page.clock.runFor(2_000);
    expect(saves, 'one save at a time').toBe(1);
    release();
    await expectLines(request, plan, [page], [...TEXT, 'first second']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('leaving the page right after a slow save: what was typed during that save is sent', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const first = await newSafePage(request, owner, content(['Page one']));
    const second = await newSafePage(request, owner, content(['Page two']));
    await page.clock.install();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let saves = 0;
    await page.route(SAVES, async (route) => {
      saves += 1;
      if (saves === 1) await held;
      await route.fallback();
    });
    await openAs(page, owner, first);
    await typeLine(page, 'first');
    await expect.poll(() => saves).toBe(1);
    // From here on the next autosave does not fall due.
    await stopTime(page);
    await typeAtEnd(page, ' second');
    release();
    await expect(saveStatus(page)).toHaveText('Saved');
    await expectLines(request, first, [], ['Page one', 'first']);
    await clickInSidebar(page, second.title);
    await expectLines(request, first, [], ['Page one', 'first second']);
  });

  test('switching pages with a save under way: each page keeps its own text', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const first = await newSafePage(request, owner, content(['Page one']));
    const second = await newSafePage(request, owner, content(['Page two']));
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let saves = 0;
    await page.route(SAVES, async (route) => {
      saves += 1;
      await held;
      await route.fallback();
    });
    await openAs(page, owner, first);
    await expect.poll(() => shownLines(page)).toEqual(['Page one']);
    await typeLine(page, 'on its way');
    await expect.poll(() => saves).toBe(1);
    await typeAtEnd(page, ' and typed last');
    await clickInSidebar(page, second.title);
    await expect.poll(() => shownLines(page)).toEqual(['Page two']);
    await typeLine(page, 'for page two');
    release();
    await expectLines(request, second, [page], ['Page two', 'for page two']);
    await expectLines(request, first, [], ['Page one', 'on its way and typed last']);
    await clickInSidebar(page, first.title);
    await expectLines(request, first, [page], ['Page one', 'on its way and typed last']);
  });
});

test.describe('handing back', () => {
  test('live editing comes back after REST saved: the same text, once', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const net = await Network.on(page);
    const tickets = await failRequests(page, TICKET, 503);
    await openAs(page, owner, plan);
    await expect.poll(() => shownLines(page), { timeout: 10_000 }).toEqual(TEXT);
    await typeLine(page, 'typed over REST');
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
    await typeAtEnd(page, ' and unsaved');
    await tickets.stop();
    // One session to hand the page over, a second one with the new live document.
    await expect.poll(() => net.opened, { timeout: 20_000 }).toBeGreaterThan(1);
    await typeLine(page, 'typed live again');
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST and unsaved', 'typed live again']);
  });

  for (const others of [[], ['theirs']]) {
    test(`live editing answers once and is gone again${others.length ? ', and someone else saved in between' : ''}: REST goes on with the page as it is now`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      const isEditable = async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true';
      let tickets = 0;
      let letIn = Infinity;
      await page.clock.install();
      await page.route(TICKET, async (route) => {
        tickets += 1;
        if (tickets === letIn) return route.fallback();
        return route.fulfill({ status: 503, json: { error: 'test' } });
      });
      const saved = [...TEXT, 'typed over REST', ...others];
      await openAs(page, owner, plan);
      await passTimeUntil(page, isEditable);
      await typeLine(page, 'typed over REST');
      await page.clock.runFor(1000);
      await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
      letIn = tickets + 1;
      // The ticket after that one belongs to the new live document: the page has been handed over, and is on hold.
      await passTimeUntil(page, async () => tickets > letIn);
      await expectFrozen(page);
      if (others.length) await saveOverRest(request, plan, content(saved));
      await passTimeUntil(page, isEditable);
      expect(await shownLines(page)).toEqual(saved);
      await typeLine(page, 'typed over REST again');
      await page.clock.runFor(1000);
      await expectLines(request, plan, [page], [...saved, 'typed over REST again']);
    });
  }

  /** REST owns the page: live editing is refused until `letLive`, and `answer` decides what every save gets. */
  async function overRest(page: Page, request: APIRequestContext, answer: (route: Route) => Promise<unknown>, who: 'owner' | 'editor' = 'owner') {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const user = who === 'owner' ? owner : await memberOf(request, plan, 'editor', 'Ed Editor');
    let saves = 0;
    await page.clock.install();
    const tickets = await failRequests(page, TICKET, 503);
    await page.route(SAVES, async (route) => {
      if (route.request().method() === 'GET') return route.fallback();
      saves += 1;
      await answer(route);
    });
    await openAs(page, user, plan);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await typeLine(page, 'typed over REST');
    await passTimeUntil(page, async () => saves > 0);
    return { owner, plan, saves: () => saves, letLive: tickets.stop };
  }

  for (const status of [413, 500, 0]) {
    test(`words whose save fails (${status || 'network'}) go into the live page, and no save is left behind`, async ({ page, request }) => {
      const { plan, saves, letLive } = await overRest(page, request, (route) =>
        status ? route.fulfill({ status, json: { error: 'test' } }) : route.abort('internetdisconnected'),
      );
      const failed = status === 413 ? 'Could not save that change.' : 'Saving paused, retrying'; // too large: not repeated
      await expect(saveStatus(page)).toHaveText(failed);
      expect(await storedLines(request, plan)).toEqual(TEXT);
      await letLive();
      await backLive(page);
      await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
      await expect(saveStatus(page)).not.toHaveText(failed);
      const sent = saves();
      await page.clock.runFor(60_000);
      expect(saves()).toBe(sent);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('the connection drops while such words are on their way into the live page: they get there after it, once', async ({ page, request }) => {
    const net = await Network.on(page);
    const { plan, letLive } = await overRest(page, request, (route) => route.fulfill({ status: 413, json: { error: 'test' } }));
    net.dropAtNextEdit = 'offline';
    await letLive();
    await passTimeUntil(page, async () => net.dropAtNextEdit === null);
    expect(await storedLines(request, plan)).toEqual(TEXT);
    expect(await shownLines(page)).toEqual([...TEXT, 'typed over REST']);
    net.restore();
    await backLive(page);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  for (const when of ['at once', 'after more was typed and stored']) {
    test(`a save without an answer does not hold up live editing, and overwrites nothing when it gets through later (${when})`, async ({ page, request }) => {
      let held: Route | undefined;
      const { plan, saves, letLive } = await overRest(page, request, async (route) => (held = route));
      await letLive();
      await backLive(page);
      let lines = [...TEXT, 'typed over REST'];
      if (when !== 'at once') {
        await typeLine(page, 'typed live');
        lines = [...lines, 'typed live'];
        await page.clock.runFor(1000);
        await expectLines(request, plan, [page], lines);
      }
      const answered = page.waitForResponse((response) => SAVES.test(response.url()));
      await held!.continue();
      const status = (await answered).status();
      // Refused, unless it is so quick that the server has not taken the words from the live page yet: then it is the same text.
      if (when !== 'at once') expect(status).toBe(412);
      await backLive(page);
      await expectLines(request, plan, [page], lines);
      expect(saves()).toBe(1);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('a save arrives and its answer is lost, and more is typed: live editing comes back without a question', async ({ page, request }) => {
    let stored = 0;
    const { plan, letLive } = await overRest(page, request, async (route) => {
      // The server gets the first one. The browser never hears of it.
      if (stored === 0) stored = (await route.fetch()).status();
    });
    await expect.poll(() => stored).toBe(200);
    await typeLine(page, 'typed after it');
    await letLive();
    await backLive(page);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST', 'typed after it']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('a save that is never answered does not hold up the next ones, when REST has the page once more', async ({ page, request }) => {
    const net = await Network.on(page);
    let asked = 0;
    const { plan, letLive } = await overRest(page, request, async (route) => {
      asked += 1;
      if (asked > 1) await route.fallback();
    });
    await letLive();
    await backLive(page);
    await page.clock.runFor(1000);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
    await net.drop('no live editing');
    await expectFrozen(page);
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await typeLine(page, 'and once more');
    await page.clock.runFor(1000);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST', 'and once more']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('words that cannot be saved over REST, and someone else wrote another line: both are on the page and stored, without a question', async ({ page, request }) => {
    const { plan, letLive } = await overRest(page, request, (route) => route.fulfill({ status: 413, json: { error: 'test' } }));
    await saveOverRest(request, plan, content([...TEXT, 'theirs']));
    await letLive();
    await backLive(page);
    // Every save over REST is still refused here: what is in the database came through the live page.
    await expectLines(request, plan, [page], [...TEXT, 'theirs', 'typed over REST']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  for (const choice of ['Keep mine', 'Load their version']) {
    test(`words that cannot be saved over REST, and someone else changed the same line: the person chooses, and the page is live again (${choice})`, async ({ page, request }) => {
      const { plan, letLive } = await overRest(page, request, (route) => route.fulfill({ status: 413, json: { error: 'test' } }));
      const [mine, theirs] = [[TEXT[0], `${TEXT[1]} of mine`, 'typed over REST'], [TEXT[0], `${TEXT[1]} of theirs`]];
      await putCaret(page, TEXT[1], 'end');
      await page.keyboard.type(' of mine');
      await saveOverRest(request, plan, content(theirs));
      await letLive();
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      expect(await shownLines(page)).toEqual(mine);
      expect(await storedLines(request, plan)).toEqual(theirs);
      await page.getByRole('button', { name: choice }).click();
      await backLive(page);
      await expectLines(request, plan, [page], choice === 'Keep mine' ? mine : theirs);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  test('live editing answers once and is gone again while words cannot be saved: they stay, and are saved over REST later', async ({ page, request }) => {
    let failing = true;
    const { plan, letLive } = await overRest(page, request, (route) => (failing ? route.fulfill({ status: 500, json: { error: 'test' } }) : route.fallback()));
    let tickets = 0;
    await letLive();
    await page.route(TICKET, async (route) => {
      tickets += 1;
      await (tickets === 1 ? route.fallback() : route.fulfill({ status: 503, json: { error: 'test' } }));
    });
    await passTimeUntil(page, async () => tickets > 1);
    await expectFrozen(page);
    failing = false;
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    await page.clock.runFor(1000);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the page was locked before the words could be saved: they stay on the screen, and are stored once it is unlocked', async ({ page, request }) => {
    // An editor: the owner may go on editing a locked page.
    const { owner, plan, letLive } = await overRest(page, request, (route) => route.fulfill({ status: 500, json: { error: 'test' } }), 'editor');
    const setLocked = async (locked: boolean) => {
      const res = await request.patch(`/api/pages/${plan.id}`, { headers: authz(owner), data: { locked } });
      expect(res.ok(), await res.text()).toBeTruthy();
    };
    await setLocked(true);
    let sessions = 0;
    page.on('websocket', (socket) => (sessions += socket.url().includes('/api/collab/') ? 1 : 0));
    await letLive();
    // The second one brings the live document, which is read-only.
    await passTimeUntil(page, async () => sessions > 1);
    await page.clock.runFor(5_000);
    expect(await shownLines(page)).toEqual([...TEXT, 'typed over REST']);
    expect(await storedLines(request, plan)).toEqual(TEXT);
    // Not shown as a live page that merely cannot be edited: the words are not stored.
    await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
    await setLocked(false);
    await backLive(page);
    await expectLines(request, plan, [page], [...TEXT, 'typed over REST']);
  });
});

test.describe('the first save after REST took over', () => {
  for (const choice of ['Load their version', 'Keep mine']) {
    test(`someone else saved the same line just before it (409): the person chooses (${choice})`, async ({ page, request }) => {
      const owner = await newUser(request, 'Olive Owner');
      const plan = await newSafePage(request, owner, content(TEXT));
      await openAs(page, owner, plan);
      await expectEditable(page);
      let saves = 0;
      await page.route(SAVES, async (route) => {
        saves += 1;
        if (saves === 1) await saveOverRest(request, plan, content(endingIn(' theirs', TEXT)));
        await route.fallback();
      });
      await addRefused(page, 'behind the last line', ' mine');
      await expect(page.getByText(CONFLICT)).toBeVisible();
      expect(await shownLines(page)).toEqual(endingIn(' mine', TEXT));
      expect(await storedLines(request, plan)).toEqual(endingIn(' theirs', TEXT));
      await page.getByRole('button', { name: choice }).click();
      await expectLines(request, plan, [page], endingIn(choice === 'Keep mine' ? ' mine' : ' theirs', TEXT));
    });
  }

  test('the server cannot store it now (503): it says so and is tried again', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await openAs(page, owner, plan);
    await expectEditable(page);
    const saves = await failRequests(page, SAVES, 503, ['PATCH', 'POST']);
    await addRefused(page, 'on a new line', 'mine');
    await expect(saveStatus(page)).toHaveText('Saving paused, retrying');
    await expect.poll(saves.count).toBeGreaterThan(1);
    expect(await shownLines(page)).toEqual([...TEXT, 'mine']);
    await saves.stop();
    await expectLines(request, plan, [page], [...TEXT, 'mine']);
    await expect(saveStatus(page)).toHaveText('Saved');
  });
});

test.describe('page changed by others', () => {
  test('an older version is restored by someone else while the page is open: the open page shows it', async ({ page, request }) => {
    const { plan, owner, other } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Ed Editor']);
    await openAs(page, other, plan);
    await expectEditable(page);
    await saveOverRest(request, plan, content([...TEXT, 'written before the restore']));
    await expectLines(request, plan, [page], [...TEXT, 'written before the restore']);
    const listed = await request.get(`/api/pages/${plan.id}/versions`, { headers: authz(owner) });
    const { items } = (await listed.json()) as { items: Array<{ id: string }> };
    const restored = await request.post(`/api/pages/${plan.id}/versions/${items.at(-1)!.id}/restore`, { headers: authz(owner) });
    expect(restored.ok(), await restored.text()).toBeTruthy();
    const now = await storedLines(request, plan);
    await expect.poll(() => shownLines(page)).toEqual(now);
    await typeLine(page, 'typed after the restore');
    await expectLines(request, plan, [page], [...now, 'typed after the restore']);
  });

  for (const late of [0, 50, 150, 400]) {
    test(`the page is locked right after someone typed the last letter, on a line ${late} ms slow: read-only, and every letter is on the page, locked and unlocked`, async ({ page, request }) => {
      const { plan, owner, other } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Ed Editor']);
      const lock = (locked: boolean) => request.patch(`/api/pages/${plan.id}`, { headers: authz(owner), data: { locked } });
      const net = await Network.on(page);
      await openAs(page, other, plan);
      await expectEditable(page);
      net.late = late;
      await typeLine(page, 'typed as it was locked');
      expect((await lock(true)).ok()).toBeTruthy();
      const all = [...TEXT, 'typed as it was locked'];
      expect(await storedLines(request, plan), 'as soon as it is locked').toEqual(all);
      await expectFrozen(page);
      expect(await shownLines(page)).toEqual(all);
      expect((await lock(false)).ok()).toBeTruthy();
      await page.reload();
      await clickInSidebar(page, plan.title);
      await expectLines(request, plan, [page], all);
    });
  }
});

test.describe('no write access', () => {
  test('a viewer sees the page, cannot change it, and still sees it when the connection drops', async ({ page, request }) => {
    const { plan, other: viewer } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Vera Viewer'], 'viewer');
    const net = await Network.on(page);
    await openAs(page, viewer, plan);
    await expect.poll(() => shownLines(page)).toEqual(TEXT);
    await expectFrozen(page);
    const reads = await failRequests(page, READS, 0);
    await net.drop();
    await expect.poll(reads.count, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(await shownLines(page)).toEqual(TEXT);
    await reads.stop();
    net.restore();
    await expect(saveStatus(page)).toHaveText('', { timeout: 20_000 });
    await expectLines(request, plan, [page], TEXT);
    await expectFrozen(page);
  });

  // The server ends every session of somebody who is removed. The page reads the stored text once when its connection is
  // lost, and that read learns it, unless it comes a moment before the sessions end.
  for (const reads of ['learns it', 'comes too early'] as const) {
    test(`someone is removed from the workspace while the page is open, and the next read ${reads}: nothing is stored any more`, async ({ page, request }) => {
      const { plan, owner, other } = await pageOfTwo(request, content(TEXT), ['Olive Owner', 'Ed Editor']);
      await page.clock.install();
      await openAs(page, other, plan);
      await expectEditable(page);
      let removed = () => {};
      const whenRemoved = new Promise<void>((resolve) => (removed = resolve));
      const signIn = page.getByRole('button', { name: 'Sign in' });
      await page.route(READS, async (route) => {
        if (reads === 'comes too early') return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not found"}' });
        await whenRemoved;
        return route.fallback();
      }, { times: 1 });
      const read = page.waitForResponse((response) => READS.test(new URL(response.url()).pathname));
      const gone = await request.delete(`/api/workspaces/${plan.workspaceId}/members/${other.userId}`, { headers: authz(owner) });
      expect(gone.ok(), await gone.text()).toBeTruthy();
      removed();
      expect((await read).status()).toBe(reads === 'learns it' ? 401 : 404);
      if (reads === 'comes too early') {
        await expectFrozen(page);
        await expect(saveStatus(page)).toHaveText('Reconnecting…');
        await expectLines(request, plan, [page], TEXT);
        await passTimeUntil(page, () => signIn.isVisible());
      }
      await expect(signIn).toBeVisible();
      await expectLines(request, plan, [], TEXT);
    });
  }
});

test.describe('leaving', () => {
  test('switching pages while live: the last words reach the page they were typed on', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const first = await newSafePage(request, owner, content(['Page one']));
    const second = await newSafePage(request, owner, content(['Page two']));
    await openAs(page, owner, first);
    await expect.poll(() => shownLines(page)).toEqual(['Page one']);
    await typeLine(page, 'last words');
    await clickInSidebar(page, second.title);
    await expect.poll(() => shownLines(page)).toEqual(['Page two']);
    await typeLine(page, 'for page two');
    await expectLines(request, first, [], ['Page one', 'last words']);
    await expectLines(request, second, [page], ['Page two', 'for page two']);
  });

  test('closing the tab while live: the last words are stored', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    const tab: Page = await page.context().newPage();
    await openAs(tab, owner, plan);
    await typeLine(tab, 'last words');
    await tab.close({ runBeforeUnload: true });
    await expectLines(request, plan, [], [...TEXT, 'last words']);
  });
});

test('a guest with edit rights: a refused edit keeps the page and the words', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, content(TEXT));
  if (!(await serverHasGuests(request, owner))) {
    const res = await request.post(`/api/pages/${plan.id}/guests`, { headers: authz(owner), data: { email: 'nobody@example.com', role: 'editor' } });
    expect(res.status(), 'guests are off').toBe(404);
    return;
  }
  const guest = await guestOf(request, plan, 'editor', 'Gwen Guest');
  await loginViaUi(page, guest);
  await page.getByText(plan.title).first().click();
  await addRefused(page, 'on a new line', 'refused words');
  await untilOver(page, 'REST');
  await typeLine(page, 'typed after the refusal');
  await expectLines(request, plan, [page], [...TEXT, 'refused words', 'typed after the refusal']);
});

test('ticking a to-do is stored', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const todo = { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'text', text: 'Buy milk' }] }] };
  const plan = await newSafePage(request, owner, [line('Keep this text'), todo, line('Last line')]);
  await openAs(page, owner, plan);
  await expectEditable(page);
  await bodyOf(page).locator('input[type=checkbox]').click();
  await expect.poll(async () => JSON.stringify(await storedDoc(request, plan)), { timeout: 10_000 }).toContain('"checked":true');
  await expectLines(request, plan, [page], ['Keep this text', 'Buy milk', 'Last line']);
});

test('a to-do added with the slash menu is stored with the rest of the page', async ({ page, request }) => {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, content(TEXT));
  await openAs(page, owner, plan);
  await expectEditable(page);
  await putCaret(page, TEXT[0], 'end');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/to-do');
  await expect(page.locator('.slash-item.active')).toContainText('To-do list');
  await page.keyboard.press('Enter');
  await expect(bodyOf(page).locator('input[type=checkbox]')).toBeVisible();
  await expect.poll(async () => JSON.stringify(await storedDoc(request, plan)), { timeout: 10_000 }).toContain('taskItem');
  await expectLines(request, plan, [page], TEXT);
});
