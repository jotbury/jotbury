import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  bodyOf,
  clickInSidebar,
  expectEditable,
  expectLines,
  failRequests,
  goOnIn,
  holdRequest,
  line,
  memberOf,
  Network,
  newSafePage,
  openAs,
  putCaret,
  SAVES,
  saveStatus,
  passTimeUntil,
  shownLines,
  storedLines,
  TICKET,
  untilOver,
} from './live-page.ts';
import { edit, lettersAtOnePlace, makeSlow } from './slow-page.ts';

// The live server takes edits that need a great deal of work only up to a second a minute from each person. Whoever needs
// more goes on over REST for that minute, on every page, and live editing comes back by itself.

const CONFLICT = 'Someone else changed this page while you were editing.';

const typeAt = async (page: Page, text: string, more: string) => {
  await putCaret(page, text, 'end');
  await page.keyboard.type(more);
};

test('a browser comes back with more than the live server takes from one person in a minute: REST goes on, live editing is back by itself', async ({ page, browser, context, request }) => {
  test.setTimeout(180_000);
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, [line('Ann:'), line('Bob:')]);
  const notes = await newSafePage(request, ann, [line('Notes:')]);
  const net = await Network.on(page);
  let refusedTickets = 0;
  page.on('response', (response) => {
    if (response.url().endsWith('/api/collab/ticket') && response.status() === 429) refusedTickets += 1;
  });
  await page.clock.install();
  await openAs(page, ann, plan);
  await expectEditable(page);
  const second = await context.newPage();
  await second.goto('/');
  await clickInSidebar(second, notes.title);
  await untilOver(second, 'live');
  const theirs = await (await browser.newContext()).newPage();
  await openAs(theirs, await memberOf(request, plan, 'editor', 'Bob Editor'), plan);
  await untilOver(theirs, 'live');

  // Her browser has something in its document that the server does not have yet, and words that got lost on their way.
  // About twice what one person may use in a minute: with 6,000 it was just under that on a quick machine, and nobody was refused.
  net.deliver(edit(lettersAtOnePlace(9_000)));
  net.dropAtNextEdit = 'offline';
  await typeAt(page, 'Ann:', ' one');
  await expect(saveStatus(page)).toHaveText('Reconnecting…');
  net.restore();
  await untilOver(page, 'REST');
  // Bob is live and would have to start over for a save, so each one waits up to half a minute for live editing.
  const isStored = (text: string) => passTimeUntil(page, async () => (await storedLines(request, plan))[0] === text);
  await isStored('Ann: one');
  await expectLines(request, plan, [page, theirs], ['Ann: one', 'Bob:']);
  await typeAt(page, 'Ann: one', ' two');
  await isStored('Ann: one two');
  await expect(saveStatus(page)).toHaveText('Saved');
  await expectLines(request, plan, [page, theirs], ['Ann: one two', 'Bob:']);

  // Her other tab, on another page, finds out with the next word.
  await typeAt(second, 'Notes:', ' one');
  await expect(saveStatus(second)).toHaveText('Reconnecting…');
  await untilOver(second, 'REST');
  await typeAt(second, 'Notes: one', ' two');
  await expectLines(request, notes, [second], ['Notes: one two']);
  expect(refusedTickets).toBeGreaterThan(0);

  const before = net.opened;
  // Each tab tries again every 15 to 30 s by then (MAX_BACKOFF_MS in provider.ts), so it can be that much later than the minute.
  await untilOver(page, 'live', 60_000 + 35_000);
  await untilOver(second, 'live', 35_000);
  const sessions = net.opened;
  expect(sessions - before, 'the first one learns that the page has a new document by now').toBeLessThanOrEqual(2);
  await typeAt(page, 'Ann: one two', ' three');
  await typeAt(theirs, 'Bob:', ' one');
  await typeAt(second, 'Notes: one two', ' three');
  await expectLines(request, plan, [page, theirs], ['Ann: one two three', 'Bob: one']);
  await expectLines(request, notes, [second], ['Notes: one two three']);
  expect(net.opened, 'the live session stays').toBe(sessions);
  for (const screen of [page, second, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
  await theirs.context().close();
});

test('somebody makes a page slow with many cheap edits: it gets a new document while two people type, and no word is lost or there twice', async ({ page, browser, request }) => {
  test.setTimeout(120_000);
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, [line('Ann:'), line('Bob:')]);
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  const theirs = await (await browser.newContext()).newPage();
  await openAs(theirs, await memberOf(request, plan, 'editor', 'Bob Editor'), plan);
  const eves = await (await browser.newContext()).newPage();
  const evesNet = await Network.on(eves);
  await openAs(eves, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
  for (const screen of [page, theirs, eves]) await untilOver(screen, 'live');

  /**
   * Puts numbered words into the line of this person, each in one go, and returns those that were seen on the screen. The w: how
   * many there will be depends on the machine, and "998 999 1000" is a phone number for the gate's scan for personal data.
   */
  let typing = true;
  const type = async (screen: Page, name: string) => {
    const seen: string[] = [];
    for (let n = 1; typing; n++) {
      if ((await goOnIn(screen, name)) === null) continue;
      await screen.keyboard.insertText(` w${n}`);
      if ((await shownLines(screen)).some((text) => text.startsWith(name) && text.endsWith(` w${n}`))) seen.push(`w${n}`);
    }
    return seen;
  };
  const typed = Promise.all([type(page, 'Ann:'), type(theirs, 'Bob:')]);

  await makeSlow(evesNet, net, page);
  await untilOver(page, 'live');
  await untilOver(theirs, 'live');
  await page.waitForTimeout(1_000);
  typing = false;
  const seen = await typed;
  await expect.poll(async () => (await shownLines(theirs)).join() === (await shownLines(page)).join(), { message: 'both screens show the same' }).toBe(true);
  const lines = await shownLines(page);
  await expectLines(request, plan, [page, theirs], lines);
  for (const [i, name] of ['Ann:', 'Bob:'].entries()) {
    expect(seen[i].length).toBeGreaterThan(20);
    const [first, ...words] = lines[i].split(' ');
    expect(first).toBe(name);
    expect(seen[i].filter((word) => !words.includes(word)), 'lost').toEqual([]);
    expect(words.filter((word) => !/^w\d+$/.test(word)), 'no words of ours').toEqual([]);
    expect(words, 'in order, and none twice').toEqual([...new Set(words)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
  }
  for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
  await theirs.context().close();
  await eves.context().close();
});

test('a page gets a new document because it has become slow, and two people type without a pause: every letter is there once, in its own line', async ({ page, browser, request }) => {
  test.setTimeout(120_000);
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, [line('Ann:'), line('Bob:')]);
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  const theirs = await (await browser.newContext()).newPage();
  await openAs(theirs, await memberOf(request, plan, 'editor', 'Bob Editor'), plan);
  const eves = await (await browser.newContext()).newPage();
  const evesNet = await Network.on(eves);
  await openAs(eves, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
  for (const screen of [page, theirs, eves]) await untilOver(screen, 'live');

  /** Puts the caret into this line once, and then only presses these keys, over and over. */
  let typing = true;
  const type = async (screen: Page, name: string, keys: string) => {
    await putCaret(screen, name, 'end');
    let typed = '';
    let frozen = 0;
    while (typing) {
      const key = keys[typed.length % keys.length];
      await screen.keyboard.press(key);
      typed += key;
      if ((await bodyOf(screen).getAttribute('contenteditable')) === 'false') frozen += 1;
    }
    return { line: name + typed, frozen };
  };
  const typed = Promise.all([type(page, 'Ann:', '0123456789'), type(theirs, 'Bob:', 'abcdefghij')]);
  await makeSlow(evesNet, net, page);
  await untilOver(page, 'live');
  await untilOver(theirs, 'live');
  await page.waitForTimeout(500);
  typing = false;
  const both = await typed;
  for (const { frozen } of both) expect(frozen, 'letters typed while nobody could').toBeGreaterThan(5);
  await expectLines(request, plan, [page, theirs], both.map((one) => one.line));
  for (const screen of [page, theirs]) await expect(screen.getByText(CONFLICT)).toHaveCount(0);
  await theirs.context().close();
  await eves.context().close();
});

test('the connection is lost for good just as the text is stopped for live editing: REST goes on within seconds, with what was typed meanwhile', async ({ page, request }) => {
  test.setTimeout(60_000);
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, [line('Ann:')]);
  const net = await Network.on(page);
  const down = await failRequests(page, TICKET, 503);
  await openAs(page, ann, plan);
  await untilOver(page, 'REST');

  // The text is stopped while a save is under way: live editing waits for its answer, and that is when the connection goes.
  let answer!: () => void;
  const through = new Promise<void>((resolve) => (answer = resolve));
  await page.route(SAVES, async (route) => {
    await holdRequest(page, route.request(), through);
    await route.fallback();
  });
  await Promise.all([page.waitForRequest(SAVES), typeAt(page, 'Ann:', ' one')]);
  await page.keyboard.type(' two');
  await down.stop();
  await expect(bodyOf(page)).toHaveAttribute('contenteditable', 'false', { timeout: 35_000 });
  await failRequests(page, TICKET, 503);
  await net.drop('no live editing');
  await page.keyboard.type(' three');
  answer();

  await expect(bodyOf(page)).toHaveAttribute('contenteditable', 'true', { timeout: 10_000 });
  await page.keyboard.type(' four');
  await expect(saveStatus(page)).toHaveText('Saved');
  await expectLines(request, plan, [page], ['Ann: one two three four']);
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
});
