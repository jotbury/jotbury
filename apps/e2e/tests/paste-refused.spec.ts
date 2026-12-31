import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  backLive, bodyOf, expectEditable, expectLines, insertAtEnd, line, memberOf, Network, newSafePage, openAs, passTimeUntil, putCaret, saveStatus, shownLines,
  typeLine, untilOver,
} from './live-page.ts';

// The server does not store an edit that is too large, and nothing that comes with it. The editor refuses it before it is
// in the page and says so. What was typed before and after is stored, for everybody on the page.

const TOO_LARGE = 'That is too large to add here (over 4 MB at once, or over 8 MB for the whole page).';
const FULL = 'That is too long for one paragraph (200,000 characters). Split it into several.';
const CONFLICT = 'Someone else changed this page while you were editing.';
const TEXT = ['Keep this text', 'And this line'];
const texts = (name: string, bytes: number) => Array.from({ length: bytes / 50_000 }, (_, i) => `${name} ${i} `.padEnd(50_000, 'lorem-ipsum-'));
const html = (paragraphs: string[]) => paragraphs.map((text) => `<p>${text}</p>`).join('');

/** Ann on `page` and Bob on the same one, both live. `told`: what Ann was told in a message. */
async function annAndBob(page: Page, browser: Browser, request: APIRequestContext, text: string[]) {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, text.map(line));
  const bob = await memberOf(request, plan, 'editor', 'Bob Editor');
  const told: string[] = [];
  page.on('dialog', (dialog) => {
    told.push(dialog.message());
    void dialog.accept();
  });
  await page.clock.install();
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await expectEditable(page);
  const context = await browser.newContext();
  const theirs = await context.newPage();
  await openAs(theirs, bob, plan);
  for (const screen of [page, theirs]) await untilOver(screen, 'live');
  return { plan, net, theirs, context, told, opened: net.opened };
}

/** Pastes at the caret, as from a web page or, with 'text/plain', from a text file. */
async function paste(page: Page, content: string, type = 'text/html'): Promise<void> {
  await bodyOf(page).evaluate((el, [content, type]) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(type, content);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, [content, type]);
}

const AWAY = { 'live': null, 'over REST': 'no live editing', 'without any network': 'offline' } as const;

/** Ann goes on typing without live editing, or stays live. */
async function goAway(page: Page, net: Network, how: keyof typeof AWAY): Promise<void> {
  if (how === 'live') return;
  // Without any network from the start the page stays as it is, read-only. So REST takes over first.
  await net.drop('no live editing');
  await page.clock.runFor(6_000);
  await untilOver(page, 'REST');
  if (how === 'without any network') await net.drop('offline');
}

/** Live again, if she was away. */
async function comeBack(page: Page, net: Network, how: keyof typeof AWAY): Promise<void> {
  if (how === 'live') return;
  net.restore();
  await backLive(page);
}

for (const how of ['live', 'over REST', 'without any network'] as const) {
  test(`5 MB pasted, ${how}: refused, and what is typed before and after it is stored`, async ({ page, browser, request }) => {
    const { plan, net, theirs, context, told, opened } = await annAndBob(page, browser, request, TEXT);
    await goAway(page, net, how);
    await typeLine(page, 'typed before');
    await paste(page, html(texts('pasted', 5_000_000)));
    await expect.poll(() => told).toEqual([TOO_LARGE]);
    expect(await shownLines(page)).toEqual([...TEXT, 'typed before']);
    await typeLine(page, 'typed after');
    if (how === 'over REST') {
      // It was never sent, so nothing says that a save was refused.
      await page.clock.runFor(2_000);
      await expect(saveStatus(page)).toHaveText('Saving paused, retrying'); // Bob is live, and would have to start over
      await passTimeUntil(page, async () => (await saveStatus(page).textContent()) === 'Saved');
    }
    await comeBack(page, net, how);
    await expectLines(request, plan, [page, theirs], [...TEXT, 'typed before', 'typed after']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    if (how === 'live') expect(net.opened, 'the page was live all the time').toBe(opened);
    expect(told).toEqual([TOO_LARGE]);
    await context.close();
  });

  test(`3 MB pasted, ${how}: stored`, async ({ page, browser, request }) => {
    const { plan, net, theirs, context, told } = await annAndBob(page, browser, request, TEXT);
    const pasted = texts('pasted', 3_000_000);
    await goAway(page, net, how);
    await typeLine(page, 'typed before');
    await page.keyboard.press('Enter');
    await paste(page, html(pasted));
    await typeLine(page, 'typed after');
    await comeBack(page, net, how);
    await expectLines(request, plan, [page, theirs], [...TEXT, 'typed before', ...pasted, 'typed after']);
    expect(told).toEqual([]);
    await context.close();
  });

  test(`a word typed into a full paragraph, ${how}: refused, the paragraph stays as it is, and the rest is stored`, async ({ page, browser, request }) => {
    const full = 'word '.repeat(40_000).slice(0, -5) + 'last.';
    expect(full).toHaveLength(200_000);
    const { plan, net, theirs, context, told, opened } = await annAndBob(page, browser, request, [full, ...TEXT]);
    await goAway(page, net, how);
    await putCaret(page, full, 'end');
    await page.keyboard.type('x');
    await expect.poll(() => told).toEqual([FULL]);
    await typeLine(page, 'typed after');
    // As the message says: another paragraph takes more.
    await putCaret(page, full, 'end');
    await page.keyboard.press('Enter');
    await page.keyboard.type('a new one');
    await comeBack(page, net, how);
    await expectLines(request, plan, [page, theirs], [full, 'a new one', ...TEXT, 'typed after']);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    if (how === 'live') expect(net.opened, 'the page was live all the time').toBe(opened);
    expect(told).toEqual([FULL]);
    await context.close();
  });
}

test('3 MB pasted on a page of 6 MB: refused, and everybody goes on', async ({ page, browser, request }) => {
  const { plan, net, theirs, context, told, opened } = await annAndBob(page, browser, request, TEXT);
  const text = [...TEXT, ...texts('page', 3_000_000), ...texts('more', 3_000_000)];
  for (const start of ['page', 'more']) await insertAtEnd(page, text.filter((part) => part.startsWith(start)).map(line));
  await expectLines(request, plan, [page, theirs], text);
  await putCaret(page, TEXT[1], 'end');
  await paste(page, html(texts('pasted', 3_000_000)));
  await expect.poll(() => told).toEqual([TOO_LARGE]);
  await typeLine(page, 'by Ann');
  await expectLines(request, plan, [page, theirs], [...text, 'by Ann']);
  await typeLine(theirs, 'by Bob');
  await expectLines(request, plan, [page, theirs], [...text, 'by Ann', 'by Bob']);
  expect(net.opened, 'the page was live all the time').toBe(opened);
  await context.close();
});

const cell = 'é'.repeat(1_000);
const table = `<table>${`<tr>${`<td><p>${cell}</p></td>`.repeat(10)}</tr>`.repeat(230)}</table>`;
for (const [what, content, type] of [
  ['a table of 2.3 million letters of two bytes', table, 'text/html'],
  ['a web page with a picture', `<p><img src="https://pictures.example/one.png"></p>${html(texts('pasted', 5_000_000))}`, 'text/html'],
  ['Markdown', `# Title\n\n${texts('pasted', 5_000_000).join('\n\n')}`, 'text/plain'],
] as const) {
  test(`${what}, too large: refused`, async ({ page, browser, request }) => {
    const { plan, theirs, context, told } = await annAndBob(page, browser, request, TEXT);
    await page.route('**/images/from-url', (route) => route.fulfill({ status: 502, json: { error: 'test: not fetched' } }));
    await putCaret(page, null, 'end');
    await paste(page, content, type);
    await expect.poll(() => told, { timeout: 15_000 }).toEqual([TOO_LARGE]);
    await typeLine(page, 'typed after');
    await expectLines(request, plan, [page, theirs], [...TEXT, 'typed after']);
    await context.close();
  });
}
