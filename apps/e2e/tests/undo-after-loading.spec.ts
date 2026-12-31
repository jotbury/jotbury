import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  authz, backLive, bodyOf, clickInSidebar, expectEditable, expectLines, failRequests, line, Network, newSafePage, openAs, passTimeUntil,
  putCaret, type SafePage, saveOverRest, shownLines, storedLines, TICKET, typeAtEnd, typeLine,
} from './live-page.ts';

// Undo takes back what the person typed. Until 2026-12-22 a page saved without live editing had its own loading in the
// undo history: one undo too many emptied the page, and the empty page was saved.

const TEXT = ['Keep this text', 'And this line'];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);

/** More often than there is anything to undo, and then long enough for a change to be saved (0.6 seconds). */
async function press(page: Page, keys: 'undo' | 'redo', clock?: 'clock'): Promise<void> {
  for (let i = 0; i < 6; i++) await page.keyboard.press(keys === 'undo' ? 'ControlOrMeta+z' : 'ControlOrMeta+Shift+z');
  if (clock) await page.clock.runFor(2_000);
  await page.waitForTimeout(clock ? 300 : 1_500);
}

/** A page without live editing. */
async function openWithoutLive(page: Page, request: APIRequestContext): Promise<SafePage> {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, content(TEXT));
  await failRequests(page, TICKET, 404);
  await openAs(page, owner, plan);
  return plan;
}

async function openEditLink(page: Page, request: APIRequestContext): Promise<SafePage> {
  const plan = await newSafePage(request, await newUser(request, 'Olive Owner'), content(TEXT));
  const res = await request.post(`/api/pages/${plan.id}/share`, { headers: authz(plan.owner), data: { permission: 'edit' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  await page.goto(`/p/${((await res.json()) as { token: string }).token}`);
  return plan;
}

for (const [where, open] of [['without live editing', openWithoutLive], ['through a public edit link', openEditLink]] as const) {
  test.describe(where, () => {
    test('redo and undo right after opening change nothing', async ({ page, request }) => {
      const plan = await open(page, request);
      await expectEditable(page);
      await expect.poll(() => shownLines(page)).toEqual(TEXT);
      await putCaret(page, null, 'end');
      for (const keys of ['redo', 'undo', 'redo'] as const) {
        await press(page, keys);
        await expectLines(request, plan, [page], TEXT);
      }
    });

    test('undo takes back what was typed and nothing else; redo brings it back', async ({ page, request }) => {
      const plan = await open(page, request);
      await expect.poll(() => shownLines(page)).toEqual(TEXT);
      await typeLine(page, 'typed');
      await expectLines(request, plan, [page], [...TEXT, 'typed']);
      await press(page, 'undo');
      await expectLines(request, plan, [page], TEXT);
      await press(page, 'redo');
      await expectLines(request, plan, [page], [...TEXT, 'typed']);
    });

    test('undo of words typed at once after opening leaves the page', async ({ page, request }) => {
      const plan = await open(page, request);
      await expect.poll(() => shownLines(page)).toEqual(TEXT);
      await typeAtEnd(page, '!'); // within the half second in which changes are undone together
      await press(page, 'undo');
      await expectLines(request, plan, [page], TEXT);
    });
  });
}

test('after "Load their version", undo and redo do not bring the older page back, and still work for what is typed then', async ({ page, request }) => {
  const plan = await openWithoutLive(page, request);
  await typeLine(page, 'saved');
  await expectLines(request, plan, [page], [...TEXT, 'saved']);
  const theirs = ['theirs', ...TEXT];
  await saveOverRest(request, plan, content(theirs));
  await typeAtEnd(page, ' and not saved');
  await expect(page.getByText(CONFLICT)).toBeVisible();
  await page.getByRole('button', { name: 'Load their version' }).click();
  await expectLines(request, plan, [page], theirs);
  await putCaret(page, null, 'end');
  for (const keys of ['undo', 'redo'] as const) {
    await press(page, keys);
    await expectLines(request, plan, [page], theirs);
  }
  await typeLine(page, 'typed after it');
  await expectLines(request, plan, [page], [...theirs, 'typed after it']);
  await press(page, 'undo');
  await expectLines(request, plan, [page], theirs);
});

test('after somebody else’s save was loaded by itself, undo and redo do not bring the older page back', async ({ page, request }) => {
  await page.clock.install();
  const plan = await openWithoutLive(page, request);
  await typeLine(page, 'mine');
  // The first block is deleted, as its menu does it. Undone on another text, it would come back at the start of that one.
  await bodyOf(page).evaluate((el) => {
    const { editor } = el as unknown as { editor: { state: { doc: { child(i: number): { nodeSize: number } } }; commands: { deleteRange(range: { from: number; to: number }): void } } };
    editor.commands.deleteRange({ from: 0, to: editor.state.doc.child(0).nodeSize });
  });
  await page.clock.runFor(2_000);
  await expectLines(request, plan, [page], [TEXT[1], 'mine']);
  const theirs = ['theirs', 'and nothing else'];
  await saveOverRest(request, plan, content(theirs));
  await passTimeUntil(page, async () => (await shownLines(page))[0] === 'theirs'); // looked for every 30 seconds
  await putCaret(page, null, 'end');
  for (const keys of ['undo', 'redo'] as const) {
    await press(page, keys, 'clock');
    await expectLines(request, plan, [page], theirs);
  }
});

for (const choice of [null, 'Load their version', 'Keep mine', 'both']) {
  // Both have written: in the same line, and one of them has to go, or in two places, and nobody is asked.
  const asked = choice !== null && choice !== 'both';
  const what = choice ? `with words typed as it dropped (${choice})` : 'without typing';
  test(`after a dropped connection ${what}, undo and redo change neither the page that REST took over nor the live page after it`, async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, content(TEXT));
    await page.clock.install();
    const net = await Network.on(page);
    await openAs(page, owner, plan);
    await expectEditable(page);
    if (asked) await typeAtEnd(page, ' mine');
    else if (choice) await typeLine(page, 'mine');
    // The page can be read right after the loss: that tells whether the words had got through.
    await net.drop(choice === 'both' ? 'no live editing' : 'offline');
    const theirs = asked ? ['theirs', TEXT[0], `${TEXT[1]} theirs`] : ['theirs', ...TEXT];
    await saveOverRest(request, plan, content(theirs));
    const noLive = await failRequests(page, TICKET, 503);
    net.restore();
    if (asked) {
      await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
      await page.getByRole('button', { name: choice }).click();
    }
    const kept = choice === 'both' ? [...theirs, 'mine'] : choice === 'Keep mine' ? ['theirs', TEXT[0], `${TEXT[1]} mine`] : theirs;
    const unchanged = async () => {
      await putCaret(page, null, 'end');
      for (const keys of ['undo', 'redo'] as const) {
        await press(page, keys, 'clock');
        await expectLines(request, plan, [page], kept);
      }
    };
    await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
    if (choice === 'both') {
      await passTimeUntil(page, async () => (await shownLines(page))[0] === 'theirs');
      await page.clock.runFor(2_000); // the own words still have to be saved
    }
    await expectLines(request, plan, [page], kept);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
    await unchanged();
    await noLive.stop();
    await backLive(page);
    await unchanged();
  });
}

for (const live of [false, true]) {
  test(`undo and redo on the next page change nothing there or on the page before (${live ? 'live' : 'without live editing'})`, async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    const first = await newSafePage(request, owner, content(TEXT));
    const second = await newSafePage(request, owner, content(['Another page', 'with its own text']));
    if (!live) await failRequests(page, TICKET, 404);
    await openAs(page, owner, first);
    await typeLine(page, 'typed on the first');
    await expectLines(request, first, [page], [...TEXT, 'typed on the first']);
    await clickInSidebar(page, second.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page', 'with its own text']);
    await expectEditable(page);
    await putCaret(page, null, 'end');
    for (const keys of ['undo', 'redo'] as const) {
      await press(page, keys);
      await expectLines(request, second, [page], ['Another page', 'with its own text']);
    }
    expect(await storedLines(request, first)).toEqual([...TEXT, 'typed on the first']);
  });
}
