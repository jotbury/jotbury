import { expect, test } from './fixtures.ts';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { authz, bodyOf, line, openEditLink, putCaret, saveOverRest, shownLines, storedLines, typeAtEnd, type SafePage } from './live-page.ts';

// Nobody who writes through a public edit link loses words without a warning: the question about somebody else's change
// stays in view on a long page, and the browser asks before the page is left while something typed is not stored.

const SAVES = '**/api/share/*/blocks';
const PAGE = '**/api/share/*';
const TEXT = ['Meet at nine', 'Bring the plan'];
const THEIRS = ['Meet at ten', TEXT[1]];
const banner = (page: Page) => page.locator('.conflict-banner');
const loadTheirs = (page: Page) => page.getByRole('button', { name: 'Load their version' });
const keepMine = (page: Page) => page.getByRole('button', { name: 'Keep mine' });
const status = (page: Page) => page.locator('.save-status');

/** Holds what matches back until the returned function is called. */
async function hold(page: Page, url: string): Promise<() => void> {
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  await page.route(url, async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  return go;
}

test.describe('the question stays in view', () => {
  const NUMBERS = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`);

  /** Where things are on the screen, in pixels from its top. `free`: nothing lies on it (not asked at its corners, which are round). */
  const seen = (page: Page) =>
    page.evaluate(() => {
      const look = (el: Element) => {
        const { top, bottom, left, right } = el.getBoundingClientRect();
        const spots = [0.1, 0.5, 0.9].flatMap((x) => [0.1, 0.5, 0.9].map((y) => [left + (right - left) * x, top + (bottom - top) * y]));
        return { top, bottom, free: spots.every(([x, y]) => el.contains(document.elementFromPoint(x, y))) };
      };
      const { focusNode } = getSelection()!;
      const typed = (focusNode instanceof Element ? focusNode : focusNode!.parentElement!).closest('.ProseMirror > *')!;
      return {
        bar: look(document.querySelector('.public-bar')!),
        banner: look(document.querySelector('.conflict-banner')!),
        buttons: [...document.querySelectorAll('.conflict-banner button')].map(look),
        typed: { ...look(typed), text: typed.textContent },
        scrolled: scrollY,
        height: innerHeight,
      };
    });

  /** The question is right below the bar, whole, and covers neither the bar nor the line that is being typed. */
  async function expectInView(page: Page, typed: string): Promise<void> {
    await expect(async () => {
      const now = await seen(page);
      expect(now.typed.text).toBe(typed);
      expect(now.bar.top).toBe(0);
      expect(Math.abs(now.banner.top - now.bar.bottom), 'from the bar to the question').toBeLessThan(1);
      expect([now.banner.free, ...now.buttons.map(({ free }) => free)]).toEqual([true, true, true]);
      expect(now.typed.top).toBeGreaterThanOrEqual(now.banner.bottom);
      expect(now.typed.bottom).toBeLessThanOrEqual(now.height);
      expect(now.typed.free).toBe(true);
    }).toPass({ timeout: 3000 });
  }

  /** Scrolls so that the top of this line is so many pixels below the top of the window. */
  const bringTo = (page: Page, text: string, top: number) =>
    page.getByText(text, { exact: true }).evaluate((el, wanted) => scrollBy(0, el.getBoundingClientRect().top - wanted), top);

  /** A visitor types at the end of this line, wherever it is on the screen, and somebody else has changed the page. */
  async function changedMeanwhile(page: Page, request: APIRequestContext, at: string, top: number | null, content = NUMBERS.map(line)): Promise<SafePage> {
    const shared = await openEditLink(page, request, content);
    await expect(page.getByText('line 120', { exact: true })).toBeAttached();
    await saveOverRest(request, shared, THEIRS.map(line));
    await putCaret(page, at, 'end');
    if (top !== null) await bringTo(page, at, top);
    await page.keyboard.type('!');
    await expect(banner(page)).toBeAttached();
    return shared;
  }

  test('where the bar has two lines, on a very narrow screen, it stands below both', async ({ page, request }) => {
    await changedMeanwhile(page, request, 'line 120', null);
    await expectInView(page, 'line 120!');
    const oneLine = (await seen(page)).bar.bottom;
    await page.setViewportSize({ width: 220, height: 667 });
    await expect(async () => {
      const { bar, banner: question } = await seen(page);
      expect(bar.bottom).toBeGreaterThan(oneLine);
      expect(Math.abs(question.top - bar.bottom)).toBeLessThan(1);
    }).toPass({ timeout: 3000 });
  });

  for (const [device, viewport] of [['a phone', { width: 375, height: 667 }], ['a computer', { width: 1280, height: 720 }]] as const) {
    test.describe(`on ${device}`, () => {
      test.use({ viewport });

      test('far down on a long page, while typing goes on and while scrolling, and it can be answered there', async ({ page, request }) => {
        const shared = await changedMeanwhile(page, request, 'line 120', null);
        await expectInView(page, 'line 120!');
        expect((await seen(page)).scrolled).toBeGreaterThan(1000);
        for (const word of ['one', 'two', 'three', 'four', 'five']) {
          await page.keyboard.press('Enter');
          await page.keyboard.type(word);
          await expectInView(page, word);
        }
        await bringTo(page, 'line 60', 300);
        const middle = await seen(page);
        expect(Math.abs(middle.banner.top - middle.bar.bottom)).toBeLessThan(1);
        expect(middle.banner.free).toBe(true);
        await keepMine(page).click();
        await expect(banner(page)).toHaveCount(0);
        expect(Math.abs((await page.evaluate(() => scrollY)) - middle.scrolled), 'the page stays where it is').toBeLessThan(200);
        await expect.poll(async () => (await storedLines(request, shared)).slice(-6)).toEqual(['line 120!', 'one', 'two', 'three', 'four', 'five']);
      });

      test('at the top of the page it stands where it always stood, above the text and below the buttons', async ({ page, request }) => {
        await changedMeanwhile(page, request, 'line 1', null);
        await page.evaluate(() => scrollTo(0, 0));
        const { banner: question, typed } = await seen(page);
        const buttons = (await page.locator('.editor-toolbar').boundingBox())!;
        expect(question.top - (buttons.y + buttons.height)).toBeCloseTo(14, 0);
        expect(typed.top).toBeGreaterThanOrEqual(question.bottom + 12);
      });

      test('it does not cover the line that is typed when it appears, nor when it grows', async ({ page, request }) => {
        await changedMeanwhile(page, request, 'line 60', 50); // right below the bar, where the question is going to be
        await expectInView(page, 'line 60!');
        await bringTo(page, 'line 60!', (await seen(page)).banner.bottom + 1);
        await page.route(PAGE, (route) => route.abort(), { times: 1 });
        await loadTheirs(page).click();
        await expect(page.getByText('Could not load the latest version.')).toBeVisible();
        await expectInView(page, 'line 60!');
      });

      test('the caret does not go up behind it', async ({ page, request }) => {
        await changedMeanwhile(page, request, 'line 60', 300);
        await expectInView(page, 'line 60!');
        for (let up = 59; up > 30; up -= 1) {
          await page.keyboard.press('ArrowUp');
          await expectInView(page, `line ${up}`);
        }
      });

      test('a line that was scrolled behind it comes out again when somebody types in it', async ({ page, request }) => {
        await changedMeanwhile(page, request, 'line 60', 300);
        await expectInView(page, 'line 60!');
        await bringTo(page, 'line 60!', 60);
        expect((await seen(page)).typed.free).toBe(false);
        await page.keyboard.type('?');
        await expectInView(page, 'line 60!?');
      });

      test('who has scrolled away from the line stays there when the question appears', async ({ page, request }) => {
        const shared = await openEditLink(page, request, NUMBERS.map(line));
        await expect(page.getByText('line 120', { exact: true })).toBeAttached();
        await saveOverRest(request, shared, THEIRS.map(line));
        const answer = await hold(page, SAVES);
        await putCaret(page, 'line 20', 'end');
        await page.keyboard.type('!');
        await expect(status(page)).toHaveText('Saving…');
        await bringTo(page, 'line 90', 400);
        answer();
        await expect(banner(page)).toBeAttached();
        await page.waitForTimeout(500);
        const at = await page.getByText('line 90', { exact: true }).evaluate((el) => el.getBoundingClientRect().top);
        expect(Math.abs(at - 400)).toBeLessThan(2);
        const { bar, banner: question } = await seen(page);
        expect(Math.abs(question.top - bar.bottom)).toBeLessThan(1);
      });

      for (const colorScheme of ['light', 'dark'] as const) {
        test(`the text that scrolls under it does not show through, nor lie on it (${colorScheme})`, async ({ page, request }) => {
          await page.emulateMedia({ colorScheme });
          const code = { type: 'codeBlock', content: [{ type: 'text', text: 'let a = 1;\n'.repeat(12) }] };
          await changedMeanwhile(page, request, 'line 120', null, [...NUMBERS.slice(0, 60), code, ...NUMBERS.slice(60)].map((one) => (typeof one === 'string' ? line(one) : one)));
          for (const under of ['line 60', 'line 100']) {
            await bringTo(page, under, 40);
            const { bar, banner: question } = await seen(page);
            expect(Math.abs(question.top - bar.bottom)).toBeLessThan(1);
            expect(question.free, `with ${under} under it`).toBe(true);
            const { x, width } = (await banner(page).boundingBox())!;
            const clip = { x, y: question.top, width, height: question.bottom - question.top };
            const over = await page.screenshot({ clip });
            await bodyOf(page).evaluate((el) => (el.style.visibility = 'hidden'));
            const alone = await page.screenshot({ clip });
            await bodyOf(page).evaluate((el) => (el.style.visibility = ''));
            expect(over.equals(alone), `with ${under} under it`).toBe(true);
          }
        });
      }
    });
  }
});

test.describe('the browser asks before the page is left', () => {
  const close = (page: Page): Promise<unknown> => page.close({ runBeforeUnload: true });
  // The page is gone before it can answer.
  const WAYS: Array<[string, typeof close]> = [
    ['closed', close],
    ['reloaded', (page) => page.evaluate(() => location.reload()).catch(() => {})],
    ['left for another', (page) => page.evaluate(() => location.assign('/forgot-password')).catch(() => {})],
  ];

  /** Leaves the page, and stays if the browser asks. Whether it asked. */
  async function asks(page: Page, leave = close): Promise<boolean> {
    const asked = new Promise<boolean>((resolve) => {
      page.once('dialog', (dialog) => void dialog.dismiss().then(() => resolve(dialog.type() === 'beforeunload')));
      page.once('close', () => resolve(false));
      page.once('framenavigated', () => resolve(false));
    });
    await leave(page);
    return asked;
  }

  /** Every save from now on gets this answer; null: none, the network fails. The returned function ends that. */
  async function answerSaves(page: Page, answer: Parameters<Route['fulfill']>[0] | null): Promise<() => Promise<void>> {
    const handler = (route: Route) => (answer ? route.fulfill(answer) : route.abort('internetdisconnected'));
    await page.route(SAVES, handler);
    return () => page.unroute(SAVES, handler);
  }

  async function opened(page: Page, request: APIRequestContext): Promise<SafePage> {
    const shared = await openEditLink(page, request, TEXT.map(line));
    await expect.poll(() => shownLines(page)).toEqual(TEXT);
    return shared;
  }

  for (const [way, leave] of WAYS) {
    test(`typed and not sent yet: asks before the page is ${way}, and the words are still there; not once they are stored`, async ({ page, request }) => {
      await page.clock.install();
      const shared = await opened(page, request);
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
      let sent = 0;
      page.on('request', (one) => (sent += one.method() === 'POST' && one.url().endsWith('/blocks') ? 1 : 0));
      await typeAtEnd(page, '!');
      expect(await asks(page, leave)).toBe(true);
      expect(sent).toBe(0);
      expect(await shownLines(page)).toEqual([TEXT[0], `${TEXT[1]}!`]);
      await page.clock.runFor(700);
      await expect(status(page)).toHaveText('Saved');
      expect(await storedLines(request, shared)).toEqual([TEXT[0], `${TEXT[1]}!`]);
      expect(await asks(page, leave)).toBe(false);
    });
  }

  test('a save is under way: asks until it has been answered', async ({ page, request }) => {
    await opened(page, request);
    const answer = await hold(page, SAVES);
    const under = page.waitForRequest(SAVES);
    await typeAtEnd(page, '!');
    await under;
    expect(await asks(page)).toBe(true);
    answer();
    await expect(status(page)).toHaveText('Saved');
    expect(await asks(page)).toBe(false);
  });

  for (const [what, answer] of [
    ['too many saves a minute (429)', { status: 429, headers: { 'retry-after': '2' }, json: { error: 'later' } }],
    ['the server cannot store it now (503)', { status: 503, headers: { 'retry-after': '2' }, json: { error: 'later' } }],
    ['the server is away', null],
  ] as const) {
    test(`${what}: asks as long as the words wait, and not once they are stored`, async ({ page, request }) => {
      const shared = await opened(page, request);
      const back = await answerSaves(page, answer);
      const over = answer ? page.waitForResponse(SAVES) : page.waitForEvent('requestfailed', (one) => one.url().endsWith('/blocks'));
      await typeAtEnd(page, '!');
      await over;
      expect(await asks(page)).toBe(true);
      await back();
      await expect(status(page)).toHaveText('Saved', { timeout: 10_000 });
      expect(await storedLines(request, shared)).toEqual([TEXT[0], `${TEXT[1]}!`]);
      expect(await asks(page)).toBe(false);
    });
  }

  for (const [what, answer] of [
    ['it is too large (413)', { status: 413, json: { error: 'too large' } }],
    ['the links have changed the page too often today (429)', { status: 429, headers: { 'retry-after': '40000' }, json: { error: 'too many changes through this link; try again later' } }],
  ] as const) {
    test(`a save was refused because ${what}: asks, and not once the words are stored`, async ({ page, request }) => {
      await opened(page, request);
      const back = await answerSaves(page, answer);
      await typeAtEnd(page, '!');
      await expect(status(page)).toHaveText('Could not save that change.');
      expect(await asks(page)).toBe(true);
      await back();
      await page.keyboard.type('!');
      await expect(status(page)).toHaveText('Saved');
      expect(await asks(page)).toBe(false);
    });
  }

  for (const choice of ['Keep mine', 'Load their version']) {
    test(`somebody else changed the page: asks until the question is answered ("${choice}")`, async ({ page, request }) => {
      const shared = await opened(page, request);
      await saveOverRest(request, shared, THEIRS.map(line));
      await typeAtEnd(page, '!');
      await expect(banner(page)).toBeVisible();
      expect(await asks(page)).toBe(true);
      const button = choice === 'Keep mine' ? keepMine(page) : loadTheirs(page);
      await page.route(PAGE, (route) => route.abort(), { times: 1 });
      await button.click();
      await expect(page.getByText(/^Could not (load the latest|save your) version\.$/)).toBeVisible();
      for (const back of [keepMine(page), loadTheirs(page)]) await expect(back).toBeEnabled();
      expect(await asks(page), 'the choice could not be carried out').toBe(true);
      const answer = await hold(page, PAGE);
      await button.click();
      await expect(button).toBeDisabled();
      if (choice === 'Keep mine') expect(await asks(page), 'the words are on their way').toBe(true);
      answer();
      await expect(banner(page)).toHaveCount(0);
      expect(await storedLines(request, shared)).toEqual(choice === 'Keep mine' ? [TEXT[0], `${TEXT[1]}!`] : THEIRS);
      expect(await asks(page)).toBe(false);
    });
  }

  test('"Load their version" was chosen and is on its way: the visitor has given the words up, nothing asks', async ({ page, request }) => {
    const shared = await opened(page, request);
    await saveOverRest(request, shared, THEIRS.map(line));
    await typeAtEnd(page, '!');
    await hold(page, PAGE);
    await loadTheirs(page).click();
    await expect(loadTheirs(page)).toBeDisabled();
    expect(await asks(page)).toBe(false);
  });

  test('a page that is only read does not ask, also when the editor shows the text in a slightly other form than it is stored', async ({ page, request }) => {
    const cell = (text: string) => ({ type: 'tableCell', content: [line(text)] });
    const rows = [{ type: 'tableRow', content: [cell('a'), cell('b')] }, { type: 'tableRow', content: [cell('c')] }];
    const shared = await openEditLink(page, request, [line('Read me'), { type: 'heading', content: [{ type: 'text', text: 'No level' }] }, { type: 'table', content: rows }, line('The end')]);
    await expect.poll(() => bodyOf(page).innerText()).toContain('The end');
    const [before, after] = [await storedLines(request, shared), await bodyOf(page).locator('td').count()];
    expect([before.length, after]).toEqual([4, 3]);
    await page.getByText('Read me').click();
    await page.keyboard.press('ArrowDown');
    await page.getByText('b', { exact: true }).click();
    await expect(status(page)).toHaveText('');
    expect(await asks(page)).toBe(false);
  });

  test('a link that only shows the page never asks', async ({ page, request }) => {
    const shared = await opened(page, request);
    const res = await request.post(`/api/pages/${shared.id}/share`, { headers: authz(shared.owner), data: { permission: 'view' } });
    await page.goto(`/p/${((await res.json()) as { token: string }).token}`);
    await expect(page.getByText('Shared view')).toBeVisible();
    await page.getByText(TEXT[1]).click();
    await page.keyboard.type('!');
    expect(await shownLines(page)).toEqual(TEXT);
    expect(await asks(page)).toBe(false);
  });
});
