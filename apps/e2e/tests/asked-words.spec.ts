import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, newUser, okay, type TestUser } from '../helpers.ts';
import {
  authz, bodyOf, clickInSidebar, expectEditable, failRequests, line, memberOf, newSafePage, nextSaveHangs, openAs, outsiderOf, passTimeUntil, type SafePage, SAVES, saveOverRest,
  shownLines, stopTime, storedLines, TICKET, typeAtEnd,
} from './live-page.ts';

// "Someone else changed this page while you were editing": whoever is asked has their words in the history of the page from
// that moment on, whatever they do then (2026-12-23). Until then the words were only on their own screen.

const TEXT = ['Keep this text', 'And this line'];
const LARGE = [TEXT[0], 'lorem ipsum '.repeat(6_000).trim()];
const CONFLICT = 'Someone else changed this page while you were editing.';
const content = (lines: string[]) => lines.map(line);
const ending = (lines: string[], words: string) => [...lines.slice(0, -1), lines.at(-1) + words];

const PEOPLE = ['a member', 'a guest'] as const;
type Who = (typeof PEOPLE)[number];

/** The last line of every version of the page, with the id of its author, the newest first. */
async function history(request: APIRequestContext, plan: SafePage): Promise<string[]> {
  const read = async (path: string) => {
    const res = await request.get(`/api/pages/${plan.id}/versions${path}`, { headers: authz(plan.owner) });
    await okay(res);
    return res.json();
  };
  type Node = { text?: string; content?: Node[] };
  const textOf = (node: Node): string => node.text ?? (node.content ?? []).map(textOf).join('');
  const { items } = (await read('?limit=50')) as { items: Array<{ id: string; author: { id: string } }> };
  return Promise.all(items.map(async ({ id, author }) => `${author.id}: ${textOf(((await read(`/${id}`)) as { content: Node }).content?.content?.at(-1) ?? {}).slice(-60)}`));
}
const of = (user: TestUser, lines: string[]) => `${user.userId}: ${lines.at(-1)!.slice(-60)}`;
const keptOf = async (request: APIRequestContext, plan: SafePage, user: TestUser) => (await history(request, plan)).filter((entry) => entry.startsWith(`${user.userId}: `));

/**
 * A page that REST owns, on which somebody else has saved the last line meanwhile. The time stands still, and nothing is typed yet.
 * Whoever writes in that line too is asked: what is in different lines is brought together, see joined-text.spec.ts.
 */
async function overtaken(page: Page, request: APIRequestContext, { text = TEXT, who = 'a member' as Who } = {}) {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, content(text));
  const next = await newSafePage(request, owner, content(['Another page']));
  const person = who === 'a member' ? await memberOf(request, plan, 'editor', 'Ann Asked') : await outsiderOf(request, [plan, next], 'Gwen Guest');
  await page.clock.install();
  await failRequests(page, TICKET, 404);
  await openAs(page, person, plan);
  await expectEditable(page);
  const passTime = await stopTime(page);
  const theirs = ending(text, ' saved by somebody else');
  await saveOverRest(request, plan, content(theirs));
  return { plan, next, owner, person, theirs, passTime };
}
const asked = (page: Page) => page.getByText(CONFLICT);
/** Types, and the save that follows is refused. */
async function typeAndBeAsked(page: Page, passTime: Awaited<ReturnType<typeof stopTime>>, words = ' and this') {
  await typeAtEnd(page, words);
  await passTime(() => asked(page).isVisible());
}
/** Counts the requests that only keep words. */
function keeping(page: Page) {
  let sent = 0;
  page.on('request', (one) => void (sent += one.headers()['x-keep-only'] ? 1 : 0));
  return () => sent;
}

for (const who of PEOPLE) {
  for (const [size, text] of [['a page', TEXT], ['a page over 64 KB', LARGE]] as const) {
    test(`${size}, ${who} is asked and closes the tab: the words are in the history, and the page stays as it is`, async ({ page, request }) => {
      const { plan, person, theirs, passTime } = await overtaken(page, request, { text: [...text], who });
      const extra = keeping(page);
      await typeAndBeAsked(page, passTime);
      await page.close();
      expect(await keptOf(request, plan, person)).toEqual([of(person, ending([...text], ' and this'))]);
      expect(await storedLines(request, plan)).toEqual(theirs);
      expect(extra(), 'the refused save has brought them').toBe(0);
    });
  }
}

test('what is typed while the question is open is kept too, in the same entry, and with the last letter when the tab is closed', async ({ page, request }) => {
  const { plan, person, theirs, passTime } = await overtaken(page, request);
  const extra = keeping(page);
  await typeAndBeAsked(page, passTime);
  await typeAtEnd(page, ', and more');
  await passTime(async (passed) => passed >= 3_500);
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this, and more'))]);
  expect(extra()).toBe(1);
  await typeAtEnd(page, ', to the end');
  await page.close();
  await expect.poll(() => keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this, and more, to the end'))]);
  expect(await storedLines(request, plan)).toEqual(theirs);
});

test('a page over 64 KB: what is typed while the question is open is kept after a moment', async ({ page, request }) => {
  const { plan, person, passTime } = await overtaken(page, request, { text: LARGE });
  await typeAndBeAsked(page, passTime);
  await typeAtEnd(page, ', and more');
  await passTime(async (passed) => passed >= 700);
  await page.close();
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(LARGE, ' and this, and more'))]);
});

// Both can arrive in the same moment. The tab that goes cannot wait for the first answer, so the second save does not know of
// the first one and is refused.
test('the tab is closed while an earlier save is stored and its answer still on the way: the page has those words, and the history has all of them, under the name of the person', async ({ page, request }) => {
  const plan = await newSafePage(request, await newUser(request, 'Olive Owner'), content(TEXT));
  const person = await memberOf(request, plan, 'editor', 'Ann Early');
  await page.clock.install();
  await failRequests(page, TICKET, 404);
  await openAs(page, person, plan);
  await expectEditable(page);
  const passTime = await stopTime(page);
  const hangs = await nextSaveHangs(page, 'stored');
  await typeAtEnd(page, ' and this');
  await passTime(hangs);
  await expect.poll(() => storedLines(request, plan)).toEqual(ending(TEXT, ' and this'));
  await typeAtEnd(page, ', and more');
  await page.close();
  await expect.poll(async () => (await keptOf(request, plan, person))[0]).toBe(of(person, ending(TEXT, ' and this, and more')));
  expect(await storedLines(request, plan)).toEqual(ending(TEXT, ' and this'));
});

test('two people are asked at once: the words of both are in the history, each under their own name', async ({ page, request, browser }) => {
  const { plan, person, theirs, passTime } = await overtaken(page, request);
  const other = await (await browser.newContext()).newPage();
  const ben = await memberOf(request, plan, 'editor', 'Ben Beside');
  await other.clock.install();
  await failRequests(other, TICKET, 404);
  await openAs(other, ben, plan);
  await expectEditable(other);
  const passTheirs = await stopTime(other);
  await saveOverRest(request, plan, content(ending(theirs, ' and once more')));
  await typeAndBeAsked(page, passTime, ' by Ann');
  await typeAndBeAsked(other, passTheirs, ' by Ben');
  await Promise.all([page.close(), other.context().close()]);
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' by Ann'))]);
  expect(await keptOf(request, plan, ben)).toEqual([of(ben, ending(theirs, ' by Ben'))]);
});

test('"Load their version": the page shows theirs, and the own words stay in the history, to the last letter', async ({ page, request }) => {
  const { plan, person, theirs, passTime } = await overtaken(page, request);
  await typeAndBeAsked(page, passTime);
  await typeAtEnd(page, ', and more');
  await page.getByRole('button', { name: 'Load their version' }).click();
  await expect.poll(() => shownLines(page)).toEqual(theirs);
  await expect(asked(page)).toHaveCount(0);
  const first = of(person, ending(TEXT, ' and this, and more'));
  await expect.poll(() => keptOf(request, plan, person)).toEqual([first]);

  // The next question is another one: it does not write over the words of the first.
  await saveOverRest(request, plan, content(ending(theirs, ' once more')));
  await typeAndBeAsked(page, passTime, ' second');
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(theirs, ' second')), first]);
});

for (const then of ['stays on the page', 'goes to another page'] as const) {
  test(`"Load their version" while saves hang, and the person ${then}: nobody waits, and the last words are in the history once when saves work again`, async ({ page, request }) => {
    const { plan, next, person, theirs, passTime } = await overtaken(page, request);
    await typeAndBeAsked(page, passTime);
    await typeAtEnd(page, ', and more');
    let failing = 0;
    let works = false;
    await page.route(SAVES, async (route) => {
      if (route.request().method() === 'GET' || works) return route.fallback();
      failing += 1;
      await route.fulfill({ status: 503, json: { error: 'busy' } });
    });
    await page.getByRole('button', { name: 'Load their version' }).click();
    await expect.poll(() => shownLines(page)).toEqual(theirs);
    if (then === 'goes to another page') await clickInSidebar(page, next.title);
    await passTime(async (passed) => passed >= 10_000);
    expect(failing).toBeGreaterThan(1);
    expect(await keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this'))]);
    works = true;
    await passTimeUntil(page, async () => (await keptOf(request, plan, person))[0] === of(person, ending(TEXT, ' and this, and more')));
    expect(await keptOf(request, plan, person)).toHaveLength(1);
    expect(await storedLines(request, plan)).toEqual(theirs);
  });
}

test('"Keep mine": the page has the own words, and they are in the history once', async ({ page, request }) => {
  const { plan, person, passTime } = await overtaken(page, request);
  // Only the save that follows a question has the server look for a second copy: an ordinary one costs nothing more.
  const looked: boolean[] = [];
  page.on('request', (sent) => void (SAVES.test(sent.url()) && sent.method() !== 'GET' && looked.push('x-kept-before' in sent.headers())));
  await typeAndBeAsked(page, passTime);
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await passTime(async () => (await storedLines(request, plan)).at(-1) === `${TEXT[1]} and this`);
  await expect.poll(() => keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this'))]);
  expect((await history(request, plan)).some((entry) => entry.endsWith(' saved by somebody else')), 'and theirs too').toBe(true);
  await expect(asked(page)).toHaveCount(0);
  await typeAtEnd(page, '.');
  await passTime(async () => (await storedLines(request, plan)).at(-1) === `${TEXT[1]} and this.`);
  expect(looked).toEqual([false, true, false]);
  await page.keyboard.press('Backspace');
  await passTime(async () => (await storedLines(request, plan)).at(-1) === `${TEXT[1]} and this`);
  // Not sent once more when nothing waits, and the next question is another one.
  const extra = keeping(page);
  await saveOverRest(request, plan, content(ending(TEXT, ' and again')));
  await typeAndBeAsked(page, passTime, ' second');
  await typeAtEnd(page, ' and third');
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await passTime(async () => (await storedLines(request, plan)).at(-1) === `${TEXT[1]} and this second and third`);
  await passTime(async (passed) => passed >= 4_000);
  expect(extra(), 'the save has brought them').toBe(0);
  await saveOverRest(request, plan, content(ending(TEXT, ' and once more')));
  await typeAndBeAsked(page, passTime, ' fourth');
  expect((await keptOf(request, plan, person)).map((entry) => entry.split('line')[1])).toEqual([
    ' and this second and third fourth', ' and this second and third', ' and this second', ' and this',
  ]);
});

test('back on the page after somebody has restored a version, while saves do not get through: the question comes without a refused save, and the words are kept once the server is back', async ({ page, request }) => {
  const { plan, next, person, theirs, passTime } = await overtaken(page, request);
  const failing = await failRequests(page, SAVES, 503, ['POST', 'PATCH']);
  await typeAtEnd(page, ' and this');
  await passTime(async () => failing.count() > 0);
  await clickInSidebar(page, next.title);
  await expect.poll(() => shownLines(page)).toEqual(['Another page']);
  const { items } = (await (await request.get(`/api/pages/${plan.id}/versions`, { headers: authz(plan.owner) })).json()) as { items: Array<{ id: string }> };
  await okay(await request.post(`/api/pages/${plan.id}/versions/${items[0].id}/restore`, { headers: authz(plan.owner) }));
  await clickInSidebar(page, plan.title);
  await passTime(() => asked(page).isVisible());
  const tries = failing.count();
  await passTimeUntil(page, async () => failing.count() > tries);
  await expect(asked(page), 'the question stays').toBeVisible();
  await expect(page.getByRole('button', { name: 'Keep mine' })).toBeEnabled();
  expect(await keptOf(request, plan, person)).toEqual([]);
  await failing.stop();
  await passTimeUntil(page, async () => (await keptOf(request, plan, person)).length > 0);
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this'))]);
  expect(await storedLines(request, plan)).toEqual(theirs);
  expect(await shownLines(page)).toEqual(ending(TEXT, ' and this'));
});

test('"Log out" while the question is open: the last words are kept first', async ({ page, request }) => {
  const { plan, person, passTime } = await overtaken(page, request);
  await typeAndBeAsked(page, passTime);
  await typeAtEnd(page, ', and more');
  await chooseWorkspaceMenuItem(page, 'Log out');
  await expect(page.getByPlaceholder('Email')).toBeVisible();
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this, and more'))]);
});

test('to another page while the question is open: the last words are kept', async ({ page, request }) => {
  const { plan, next, person, passTime } = await overtaken(page, request);
  await typeAndBeAsked(page, passTime);
  await typeAtEnd(page, ', and more');
  await clickInSidebar(page, next.title);
  await expect(bodyOf(page)).toContainText('Another page');
  await expect.poll(() => keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this, and more'))]);
});

for (const [what, status] of [['a server that keeps nothing', 409], ['a page that is gone', 404]] as const) {
  test(`${what} is asked once, and the question goes on as before`, async ({ page, request }) => {
    const { plan, person, theirs, passTime } = await overtaken(page, request);
    let asks = 0;
    await page.route(SAVES, async (route) => {
      const headers = { ...route.request().headers() };
      if (headers['x-keep-only']) {
        asks += 1;
        return route.fulfill({ status, json: { error: 'conflict', currentVersion: 2 } });
      }
      delete headers['x-keep-as'];
      await route.fallback({ headers });
    });
    await typeAndBeAsked(page, passTime);
    for (const words of [', and more', ', and more again']) {
      await typeAtEnd(page, words);
      await passTime(async (passed) => passed >= 4_000);
    }
    expect(asks).toBe(1);
    await page.getByRole('button', { name: 'Load their version' }).click();
    await expect.poll(() => shownLines(page)).toEqual(theirs);
    expect(await keptOf(request, plan, person)).toEqual([]);
  });
}

test('the right to write is taken away while the question is open: what was kept stays, nothing is added, and nobody tries for ever', async ({ page, request }) => {
  const { plan, person, passTime } = await overtaken(page, request);
  const extra = keeping(page);
  await typeAndBeAsked(page, passTime);
  await okay(await request.patch(`/api/pages/${plan.id}`, { headers: authz(plan.owner), data: { locked: true } }));
  await typeAtEnd(page, ', and more');
  await passTime(async (passed) => passed >= 20_000);
  expect(extra()).toBe(1);
  expect(await keptOf(request, plan, person)).toEqual([of(person, ending(TEXT, ' and this'))]);
});
