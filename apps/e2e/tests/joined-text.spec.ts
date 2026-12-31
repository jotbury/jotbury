import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  backLive, bodyOf, expectEditable, expectLines, failRequests, holdRequest, line, Network, newSafePage, openAs, pageOfTwo, passTimeUntil, putCaret, SAVES, savedAs, saveOverRest, saveStatus,
  shownLines, stopTime, storedLines, TICKET, type PageEditor, untilOver,
} from './live-page.ts';

// Two people write on a page while the live connection of one of them is away. What they wrote in different lines is brought
// together without a question (2026-12-25). Only who wrote in the same line as somebody else has to choose.

const TEXT = ['First line', 'Second line', 'Third line'];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);
const asked = (page: Page) => page.getByText(CONFLICT);

/** Ann on `page`, whose clock and network the test controls, and Bob on a screen of his own, both live. */
async function annAndBob(page: Page, browser: Browser, request: APIRequestContext) {
  const { plan, owner: ann, other: bob } = await pageOfTwo(request, content(TEXT), ['Ann Owner', 'Bob Editor']);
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

/** A page that REST saves, with nobody else live on it. The time stands still. */
async function overRest(page: Page, request: APIRequestContext) {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, content(TEXT));
  await page.clock.install();
  await failRequests(page, TICKET, 404);
  await openAs(page, ann, plan);
  await expectEditable(page);
  return { plan, passTime: await stopTime(page) };
}
type PassTime = Awaited<ReturnType<typeof stopTime>>;

async function typeBehind(page: Page, text: string, words: string): Promise<void> {
  await putCaret(page, text, 'end');
  await page.keyboard.type(words);
}

/** The next save waits on its way until it is let through. */
async function holdNextSave(page: Page) {
  let letThrough = () => {};
  const through = new Promise<void>((resolve) => (letThrough = resolve));
  const save = { held: 0, letThrough };
  await page.route(SAVES, async (route) => {
    if (route.request().method() !== 'PATCH' || save.held > 0) return route.fallback();
    save.held += 1;
    await holdRequest(page, route.request(), through);
    return route.fallback();
  });
  return save;
}

test('the last words were on their way when the connection was lost, and somebody else writes in another line: nobody is asked or interrupted, and both have all of it', async ({ page, browser, request }) => {
  const { plan, theirs, net, theirNet, context } = await annAndBob(page, browser, request);
  await putCaret(page, 'First line', 'end');
  net.dropAtNextEdit = 'no live editing';
  await page.keyboard.type(' by Ann');
  await expect.poll(() => net.dropAtNextEdit).toBeNull();
  await typeBehind(theirs, 'Third line', ' by Bob');
  await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saving paused, retrying');
  expect(await shownLines(page)).toEqual(['First line by Ann', 'Second line', 'Third line by Bob']);
  // The cursor is where it was.
  await page.keyboard.type(', and more');
  await theirs.keyboard.type(', too');
  await page.clock.runFor(1_000);
  await expect(saveStatus(page), 'the words are only in this tab').toHaveText('Saving paused, retrying');
  expect(theirNet.opened, 'Bob types on').toBe(1);
  net.restore();
  await backLive(page);
  await expectLines(request, plan, [page, theirs], ['First line by Ann, and more', 'Second line', 'Third line by Bob, too']);
  await expect(asked(page)).toHaveCount(0);
  expect(theirNet.opened).toBe(1);
  await context.close();
});

test('live editing does not come back: the others see the words within a minute, and start over once for it', async ({ page, browser, request }) => {
  const { plan, theirs, net, theirNet, context } = await annAndBob(page, browser, request);
  await net.drop('no live editing');
  await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
  const passTime = await stopTime(page);
  await typeBehind(page, 'First line', ' by Ann');
  await typeBehind(theirs, 'Third line', ' by Bob');
  const both = ['First line by Ann', 'Second line', 'Third line by Bob'];
  const stored = () => savedAs(page, request, plan, (lines) => lines.join() === both.join());
  expect(await passTime(stored)).toBeLessThanOrEqual(35_000);
  await expectLines(request, plan, [page, theirs], both);
  await expect(saveStatus(page)).toHaveText('Saved');
  await untilOver(theirs, 'live');
  expect(theirNet.opened).toBe(2);
  await typeBehind(page, 'First line by Ann', ' again');
  await passTime(async (passed) => passed >= 20_000);
  expect(theirNet.opened, 'not again before half a minute is over').toBe(2);
  await expect(asked(page)).toHaveCount(0);
  await context.close();
});

test('a save is refused because somebody else saved the page: their line comes in, the cursor stays, and undo takes back only the own words', async ({ page, request }) => {
  const { plan, passTime } = await overRest(page, request);
  await putCaret(page, 'Second line', 'end');
  await page.keyboard.type(' by Ann');
  await saveOverRest(request, plan, content(['New line', 'First line', 'Second line', 'Third line, too']));
  const now = (second: string) => ['New line', 'First line', second, 'Third line, too'];
  await passTime(async () => (await storedLines(request, plan)).join() === now('Second line by Ann').join());
  await expectLines(request, plan, [page], now('Second line by Ann'));
  await page.keyboard.type('!');
  await expect.poll(() => shownLines(page)).toEqual(now('Second line by Ann!'));
  for (const before of ['Second line by Ann', 'Second line', 'Second line']) {
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => shownLines(page)).toEqual(now(before));
  }
  await expect(asked(page)).toHaveCount(0);
});

test('one more save waits behind the one that is refused: it does not write over what somebody else has saved', async ({ page, request }) => {
  const { plan, passTime } = await overRest(page, request);
  const save = await holdNextSave(page);
  await typeBehind(page, 'Second line', ' by Ann');
  await passTime(async () => save.held === 1);
  await page.keyboard.type(', and more');
  await page.clock.runFor(1_000);
  await saveOverRest(request, plan, content(['First line', 'Second line', 'Third line, too']));
  const sent: string[] = [];
  page.on('request', (one) => void (one.method() === 'PATCH' && SAVES.test(one.url()) && sent.push(one.postData() ?? '')));
  save.letThrough();
  await passTime(async () => (await saveStatus(page).textContent()) === 'Saved');
  await expectLines(request, plan, [page], ['First line', 'Second line by Ann, and more', 'Third line, too']);
  // Not for a moment either: a save after it would bring the line back.
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.filter((text) => !text.includes('Third line, too'))).toEqual([]);
  await expect(asked(page)).toHaveCount(0);
});

test('a letter is being composed when somebody else has changed the page: their line waits for the end of it', async ({ page, request }) => {
  const { plan, passTime } = await overRest(page, request);
  const cdp = await page.context().newCDPSession(page);
  await typeBehind(page, 'Second line', ' caf');
  await cdp.send('Input.imeSetComposition', { text: '´', selectionStart: 1, selectionEnd: 1 });
  await saveOverRest(request, plan, content(['First line', 'Second line', 'Third line, too']));
  await passTime(async () => (await saveStatus(page).textContent()) === 'Saving paused, retrying');
  expect((await shownLines(page)).at(-1)).toBe('Third line');
  await cdp.send('Input.insertText', { text: 'é' });
  await page.keyboard.type('!');
  await passTime(async () => (await saveStatus(page).textContent()) === 'Saved');
  await expectLines(request, plan, [page], ['First line', 'Second line café!', 'Third line, too']);
  await expect(asked(page)).toHaveCount(0);
});

test.describe('both wrote in the same line', () => {
  /** Ann is asked; Bob has written in the third line as well. */
  async function askedAbout(page: Page, request: APIRequestContext) {
    const { plan, passTime } = await overRest(page, request);
    await typeBehind(page, 'Second line', ' by Ann');
    await saveOverRest(request, plan, content(['First line', 'Second line by Bob', 'Third line by Bob']));
    await passTime(() => asked(page).isVisible());
    return { plan, passTime };
  }
  const keepMine = (page: Page) => page.getByRole('button', { name: 'Keep mine' }).click();
  const answered = (page: Page, passTime: PassTime) => passTime(async () => (await saveStatus(page).textContent()) === 'Saved');

  test('"Keep mine": the own version of that line, and every other line as somebody else has it', async ({ page, request }) => {
    const { plan, passTime } = await askedAbout(page, request);
    expect(await shownLines(page)).toEqual(['First line', 'Second line by Ann', 'Third line']);
    await keepMine(page);
    await answered(page, passTime);
    await expectLines(request, plan, [page], ['First line', 'Second line by Ann', 'Third line by Bob']);
  });

  for (const [what, act, theirLines] of [
    ['joined that line and the next one', async (theirs: Page) => {
      await putCaret(theirs, 'Third line', 'start');
      await theirs.keyboard.press('Backspace');
    }, ['First line', 'Second lineThird line']],
    ['split that line', async (theirs: Page) => {
      await putCaret(theirs, 'Second line', 'end');
      // Without the arrow keys: pressed quickly, two of four had no effect.
      await bodyOf(theirs).evaluate((el) => {
        const { editor } = el as unknown as { editor: PageEditor };
        editor.commands.setTextSelection(editor.state.selection.from - 'line'.length);
      });
      await theirs.keyboard.press('Enter');
    }, ['First line', 'Second ', 'line', 'Third line']],
  ] as const) {
    test(`"Keep mine" after somebody else ${what}: every line is there, and once`, async ({ page, browser, request }) => {
      const { plan, theirs, net, context } = await annAndBob(page, browser, request);
      await net.drop('no live editing');
      await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
      const passTime = await stopTime(page);
      await typeBehind(page, 'Second line', ' by Ann');
      await act(theirs);
      await expectLines(request, plan, [], [...theirLines]);
      await passTime(() => asked(page).isVisible());
      await keepMine(page);
      await answered(page, passTime);
      await expectLines(request, plan, [page, theirs], ['First line', 'Second line by Ann', 'Third line']);
      await context.close();
    });
  }

  test('"Keep mine" while somebody else goes on writing in that line and in others: one click is enough', async ({ page, request }) => {
    const { plan, passTime } = await askedAbout(page, request);
    const save = await holdNextSave(page);
    await keepMine(page);
    await passTime(async () => save.held === 1);
    await saveOverRest(request, plan, content(['First line', 'Second line by Bob, and more', 'Third line by Bob, and more', 'Fourth line']));
    save.letThrough();
    await answered(page, passTime);
    await expectLines(request, plan, [page], ['First line', 'Second line by Ann', 'Third line by Bob, and more', 'Fourth line']);
    await expect(asked(page)).toHaveCount(0);
  });

  test('"Keep mine" while the page changes again with every try: after a few the person is asked again, and nothing is lost', async ({ page, request }) => {
    const { plan, passTime } = await askedAbout(page, request);
    let tries = 0;
    await page.route(SAVES, async (route) => {
      if (route.request().method() !== 'PATCH' || route.request().headers()['x-keep-only']) return route.fallback();
      tries += 1;
      await saveOverRest(request, plan, content(['First line', 'Second line by Bob', `Third line by Bob, ${tries}`]));
      return route.fallback();
    });
    await keepMine(page);
    await expect(asked(page)).toHaveCount(0);
    await passTime(() => asked(page).isVisible());
    expect(tries).toBe(6);
    expect((await shownLines(page))[1]).toBe('Second line by Ann');
    expect(await storedLines(request, plan)).toEqual(['First line', 'Second line by Bob', 'Third line by Bob, 6']);
  });
});
