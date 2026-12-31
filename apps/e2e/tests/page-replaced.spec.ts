import type { APIRequestContext, Browser, Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { ageHistory, loginViaUi, type TestUser } from '../helpers.ts';
import { Desk } from './big-database.ts';
import type { DocNode } from './editor-helpers.ts';
import {
  authz, bodyOf, clickInSidebar, editedOver, expectEditable, expectLines, line, Network, openAs, passTimeUntil, pageOfTwo, shownLines, storedLines, typeLine, type SafePage, untilOver,
  failRequests, saveOverRest, SAVES, TICKET,
} from './live-page.ts';

// Somebody replaces a page on purpose that others have open: an older version is restored, or a job writes the page over the
// API. What was typed on it before is in the page history, so nobody is asked about it: the new page is there at once, and
// typing goes on. Only words that the server never got, or that somebody is typing at that moment, are asked about.

const OLD = ['Keep this text', 'And this line'];
const TYPED = 'typed a while ago';
const QUESTION = 'Someone else changed this page while you were editing.';

interface Setting {
  plan: SafePage;
  /** Somebody else, who has the page open too, on `otherScreen`. */
  other: TestUser;
  otherScreen: Page;
  /** Who was asked, however short. */
  asked: string[];
}

/** Writes down in `asked` that this screen asked `who`, however short. Before the page is opened. */
async function watchQuestions(screen: Page, who: string, asked: string[]): Promise<void> {
  await screen.exposeFunction('asked', () => asked.push(who));
  await screen.addInitScript((question) => {
    const look = () => document.body?.innerText.includes(question) && (window as unknown as { asked: () => void }).asked();
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
  }, QUESTION);
}

/** Two people have the page open. The one on `page` types a line, and then nobody types for `quietFor` ms, by the clock of `page`. */
async function typedOn(page: Page, browser: Browser, request: APIRequestContext, quietFor: number, writer: 'editor' | 'owner' = 'editor'): Promise<Setting> {
  const { plan, owner, other: editor } = await pageOfTwo(request, OLD.map(line), ['Olive Owner', 'Bob Editor']);
  // What is typed in the first five minutes would go into the first entry of the history. On staging, where a test does not
  // write the database: a restore has an entry of its own.
  if (!ageHistory(plan.id, 6)) await restoreAs(request, plan, owner);
  const [one, other] = writer === 'owner' ? [owner, editor] : [editor, owner];
  const otherScreen = await (await browser.newContext()).newPage();
  const asked: string[] = [];
  await watchQuestions(page, 'the writer', asked);
  await watchQuestions(otherScreen, 'the other one', asked);
  await page.clock.install();
  await Promise.all([openAs(page, one, plan), openAs(otherScreen, other, plan)]);
  await untilOver(page, 'live');
  await untilOver(otherScreen, 'live');
  await typeLine(page, TYPED);
  await expect.poll(() => shownLines(otherScreen)).toEqual([...OLD, TYPED]);
  if (quietFor > 0) {
    // The server stores it by itself, 3 s after the last letter.
    await page.waitForTimeout(5_000);
    if (quietFor > 5_000) await page.clock.fastForward(quietFor - 5_000);
  }
  return { plan, other, otherScreen, asked };
}

async function versionsOf(request: APIRequestContext, plan: SafePage, user: TestUser): Promise<string[]> {
  const res = await request.get(`/api/pages/${plan.id}/versions`, { headers: authz(user) });
  return ((await res.json()) as { items: Array<{ id: string }> }).items.map(({ id }) => id);
}

/** The words are in the page history. */
async function expectInHistory(request: APIRequestContext, plan: SafePage, words: string): Promise<void> {
  expect(await versionsHold(request, plan, words), `"${words}" in the history`).toBe(true);
}
async function versionsHold(request: APIRequestContext, plan: SafePage, words: string): Promise<boolean> {
  const entries = await Promise.all((await versionsOf(request, plan, plan.owner)).map(async (id) =>
    (await request.get(`/api/pages/${plan.id}/versions/${id}`, { headers: authz(plan.owner) })).text()));
  return entries.some((entry) => entry.includes(words));
}

/** Opens the page history on `screen`, and stops before the last click. */
async function chooseOldest(screen: Page): Promise<void> {
  await screen.getByRole('button', { name: 'Page options' }).click();
  await screen.getByRole('menuitem', { name: 'Page history' }).click();
  await screen.getByRole('listbox', { name: 'Version list' }).getByRole('option').last().click();
  await screen.getByRole('button', { name: 'Restore this version' }).click();
}

/** Restores the page as it was before anybody typed, from no window that is open here. */
async function restoreAs(request: APIRequestContext, plan: SafePage, user: TestUser): Promise<void> {
  const oldest = (await versionsOf(request, plan, user)).at(-1);
  const res = await request.post(`/api/pages/${plan.id}/versions/${oldest}/restore`, { headers: authz(user) });
  expect(res.status(), await res.text()).toBe(200);
}

/** The new page is there without a question, and both go on typing on it. */
async function expectReplaced({ plan, otherScreen, asked }: Setting, page: Page, request: APIRequestContext, lines: string[]): Promise<void> {
  await expect.poll(() => shownLines(page), { intervals: [50] }).toEqual(lines);
  // It stayed live: the page did not go over REST first.
  await expect.poll(() => editedOver(page), { intervals: [50] }).not.toBeNull();
  expect(await editedOver(page)).toBe('live');
  await typeLine(page, 'and goes on');
  await expectLines(request, plan, [page, otherScreen], [...lines, 'and goes on']);
  await untilOver(page, 'live');
  await untilOver(otherScreen, 'live');
  await typeLine(otherScreen, 'the other one too');
  await expectLines(request, plan, [page, otherScreen], [...lines, 'and goes on', 'the other one too']);
  await expectInHistory(request, plan, TYPED);
  expect(asked, 'nobody was asked, not even for a moment').toEqual([]);
}

for (const quietFor of [5_000, 30_000]) {
  test(`an older version is restored by somebody else, ${quietFor / 1_000} s after the last letter: it is shown without a question, and typing goes on`, async ({ page, browser, request }) => {
    const setting = await typedOn(page, browser, request, quietFor);
    await restoreAs(request, setting.plan, setting.other);
    await expectReplaced(setting, page, request, OLD);
    await setting.otherScreen.context().close();
  });

  test(`an older version is restored in a second window of the same person, ${quietFor / 1_000} s after the last letter: the first one shows it without a question, and typing goes on`, async ({ page, browser, request }) => {
    const setting = await typedOn(page, browser, request, quietFor);
    const second = await page.context().newPage();
    await watchQuestions(second, 'the writer, second window', setting.asked);
    await second.goto(`/page/${setting.plan.id}`);
    await untilOver(second, 'live');
    await chooseOldest(second);
    await second.getByRole('button', { name: 'Confirm restore' }).click();
    await expectReplaced(setting, page, request, OLD);
    await expect.poll(() => shownLines(second)).toEqual([...OLD, 'and goes on', 'the other one too']);
    await setting.otherScreen.context().close();
  });
}

test('an older version is restored by somebody else a little over 2 s after the last letter, before the server has stored it by itself: the restore stores it first, so there is no question', async ({ page, browser, request }) => {
  const setting = await typedOn(page, browser, request, 0);
  await page.waitForTimeout(2_200);
  await restoreAs(request, setting.plan, setting.other);
  await expectReplaced(setting, page, request, OLD);
  await setting.otherScreen.context().close();
});

/** A job with a key of the owner. */
async function jobOf(request: APIRequestContext, plan: SafePage) {
  const made = await request.post(`/api/workspaces/${plan.workspaceId}/tokens`, { headers: authz(plan.owner), data: { name: 'job', scopes: ['blocks:read', 'blocks:write'] } });
  expect(made.status(), await made.text()).toBe(201);
  const headers = { Authorization: `Bearer ${((await made.json()) as { token: string }).token}` };
  const url = `/api/v1/pages/${plan.id}/content`;
  return {
    async replace(...lines: string[]) {
      const res = await request.put(url, { headers, data: { document: { type: 'doc', content: lines.map((text) => line(text)) }, force: true } });
      expect(res.status(), await res.text()).toBe(200);
    },
    async add(text: string) {
      const res = await request.patch(url, { headers, data: { op: 'insert_after', content: [line(text)] } });
      expect(res.status(), await res.text()).toBe(200);
    },
  };
}

for (const whose of ['the person who has it open', 'somebody else'] as const) {
  test(`a job with a key of ${whose} writes the whole page, and later adds to it: both are shown without a question, and typing goes on`, async ({ page, browser, request }) => {
    // Only an owner can make a key.
    const setting = await typedOn(page, browser, request, 5_000, whose === 'somebody else' ? 'editor' : 'owner');
    const job = await jobOf(request, setting.plan);
    await job.replace('written by a job');
    await expectReplaced(setting, page, request, ['written by a job']);
    await job.add('and added to');
    // The last letter on the page was typed just now: a line that is only added asks nobody.
    await expectLines(request, setting.plan, [page, setting.otherScreen], ['written by a job', 'and goes on', 'the other one too', 'and added to']);
    expect(setting.asked).toEqual([]);
    await setting.otherScreen.context().close();
  });
}

test('a job writes the whole page while a word is on its way to the server: its writer is asked, and has not lost it', async ({ page, browser, request }) => {
  let hears = true;
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (hears) server.send(message);
    });
  });
  const setting = await typedOn(page, browser, request, 5_000);
  const job = await jobOf(request, setting.plan);
  hears = false;
  await typeLine(page, 'on its way');
  await page.waitForTimeout(3_000);
  await job.replace('written by a job');
  hears = true;
  await expect(page.getByText(QUESTION)).toBeVisible();
  expect(await shownLines(page)).toEqual([...OLD, TYPED, 'on its way']);
  await page.getByRole('button', { name: 'Keep mine' }).click();
  // Their own lines, and otherwise the page as the job has written it.
  await expectLines(request, setting.plan, [page, setting.otherScreen], ['written by a job', TYPED, 'on its way']);
  await setting.otherScreen.context().close();
});

for (const quietFor of [0, 5_000]) {
  test(`an older version is restored in the very window that was typed in, ${quietFor ? 'after a while' : 'right after the last letter'}: no question`, async ({ page, browser, request }) => {
    const net = await Network.on(page);
    const setting = await typedOn(page, browser, request, quietFor);
    const title = page.locator('.page-title-input');
    const renamed = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith(`/pages/${setting.plan.id}`));
    await title.fill('Another name');
    await title.blur();
    expect((await renamed).status()).toBe(200);
    await chooseOldest(page);
    // The way through the panel can take two seconds, so the last word is typed when only the confirmation is left.
    if (!quietFor) await typeLine(page, 'and this just now');
    // The new page can be here long before the answer to the click.
    await page.route('**/restore', async (route) => {
      const answer = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await route.fulfill({ response: answer });
    });
    const answered = page.waitForResponse(/\/restore$/);
    await page.getByRole('button', { name: 'Confirm restore' }).click();
    await expect.poll(() => shownLines(page)).toEqual(OLD);
    await answered;
    const sessions = net.opened;
    // Longer than the page waits for a word that is still to come.
    await page.waitForTimeout(3_000);
    expect(net.opened, 'started over once').toBe(sessions);
    await expect(title, 'the name that it had then').toHaveValue(setting.plan.title);
    await page.getByLabel('Close page history').click();
    await expectReplaced(setting, page, request, OLD);
    if (!quietFor) await expectInHistory(request, setting.plan, 'and this just now');
    await setting.otherScreen.context().close();
  });
}

test('restored in the same moment in which the last letters are typed, on a slow line: the server has them first, so there is no question, and they are in the history', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  const setting = await typedOn(page, browser, request, 5_000);
  await chooseOldest(page);
  // The restore is not on this line, and would be there before them.
  net.late = 400;
  // In one go: the letters are still waiting to be sent together when the button is clicked.
  await page.getByRole('button', { name: 'Confirm restore' }).evaluate((button: HTMLElement) => {
    const { editor } = document.querySelector('.editor-body .ProseMirror') as unknown as { editor: { commands: { insertContentAt(at: number, text: string): void } } };
    editor.commands.insertContentAt(1, 'at the last moment ');
    button.click();
  });
  await expect.poll(() => shownLines(page)).toEqual(OLD);
  net.late = 0;
  await page.getByLabel('Close page history').click();
  await expectReplaced(setting, page, request, OLD);
  await expectInHistory(request, setting.plan, 'at the last moment');
  await setting.otherScreen.context().close();
});

/** "Restore" is clicked on `page`, up to the server's answer. */
async function restoreHere(page: Page): Promise<void> {
  const answered = page.waitForResponse(/\/restore$/);
  await page.getByRole('button', { name: 'Confirm restore' }).click();
  expect((await answered).status()).toBe(200);
}

/** The person was asked, sees every word, and with "Keep mine" has them on the page. */
async function expectAskedAndKept({ plan, otherScreen }: Setting, page: Page, request: APIRequestContext, word: string): Promise<void> {
  await expect(page.getByText(QUESTION)).toBeVisible({ timeout: 15_000 });
  expect(await shownLines(page)).toEqual([...OLD, TYPED, word]);
  await expect.poll(() => shownLines(otherScreen)).toEqual(OLD);
  expect(await storedLines(request, plan), 'nothing is saved over the restored page').toEqual(OLD);
  await page.getByLabel('Close page history').click();
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expectLines(request, plan, [page, otherScreen], [...OLD, TYPED, word]);
}

for (const answer of ['Keep mine', 'Load their version'] as const) {
  test(`typed on in the window in which an older version is being restored: the words are asked about, and then "${answer}"`, async ({ page, browser, request }) => {
    // The page is restored on the server, and this window has not heard of it yet.
    let hold: Array<() => void> | null = null;
    await page.routeWebSocket(/\/api\/collab\//, (ws) => {
      const server = ws.connectToServer();
      const after = (send: () => void) => (hold ? hold.push(send) : send());
      server.onMessage((message) => void after(() => ws.send(message)));
      // In its order, as on a real line: first the word, then the end.
      server.onClose((code, reason) => void after(() => void ws.close({ code: code === 1005 ? 1000 : code, reason })));
    });
    const setting = await typedOn(page, browser, request, 5_000);
    await chooseOldest(page);
    let restored = () => {};
    const isRestored = new Promise<void>((resolve) => (restored = resolve));
    await page.route('**/restore', async (route) => {
      const response = await route.fetch();
      restored();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      await route.fulfill({ response });
    });
    hold = [];
    const answered = page.waitForResponse(/\/restore$/);
    await page.getByRole('button', { name: 'Confirm restore' }).click();
    await isRestored;
    await typeLine(page, 'typed meanwhile');
    const waiting = hold;
    hold = null;
    for (const send of waiting) send();
    if (answer === 'Keep mine') {
      await expectAskedAndKept(setting, page, request, 'typed meanwhile');
      await answered;
    } else {
      await expect(page.getByText(QUESTION)).toBeVisible();
      await answered;
      await page.getByRole('button', { name: answer }).click();
      await expect.poll(() => shownLines(page)).toEqual(OLD);
      expect(await storedLines(request, setting.plan)).toEqual(OLD);
    }
    await setting.otherScreen.context().close();
  });
}

for (const [what, hears] of [
  ['the connection takes nothing any more', true],
  ['the connection hangs both ways', false],
] as const) {
  test(`restored in the very window whose last word never got to the server, ${what}: the word is asked about`, async ({ page, browser, request }) => {
    const net = await Network.on(page);
    const setting = await typedOn(page, browser, request, 5_000);
    net.held = [];
    if (!hears) net.stall();
    await typeLine(page, 'never got there');
    await chooseOldest(page);
    await restoreHere(page);
    net.held = null;
    await expectAskedAndKept(setting, page, request, 'never got there');
    await setting.otherScreen.context().close();
  });
}

test('restored in this window while its connection hangs, and nothing is missing on the server: the restored page is shown, and typing goes on', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  // The line has been on the page since before this window was opened: this person has typed nothing here.
  const setting = await typedOn(page, browser, request, 5_000);
  await page.reload();
  await untilOver(page, 'live');
  setting.asked.length = 0;
  net.stall();
  await chooseOldest(page);
  await restoreHere(page);
  await page.getByLabel('Close page history').click();
  await expect.poll(() => shownLines(page), { timeout: 15_000 }).toEqual(OLD);
  await expectReplaced(setting, page, request, OLD);
  await setting.otherScreen.context().close();
});

for (const isMissing of [false, true]) {
  test(`restored in this window right after its connection was lost, ${isMissing ? 'with a word that never got to the server: it is asked about' : 'with everything stored: no question'}`, async ({ page, browser, request }) => {
    const net = await Network.on(page);
    const setting = await typedOn(page, browser, request, 5_000);
    if (isMissing) net.held = [];
    if (isMissing) await typeLine(page, 'never got there');
    await chooseOldest(page);
    const readAgain = page.waitForResponse(/\/blocks/);
    await net.drop('no live editing');
    await readAgain;
    await restoreHere(page);
    if (isMissing) {
      await expect(page.getByText(QUESTION)).toBeVisible({ timeout: 15_000 });
      expect(await shownLines(page)).toEqual([...OLD, TYPED, 'never got there']);
      expect(await storedLines(request, setting.plan), 'nothing is saved over the restored page').toEqual(OLD);
    } else {
      net.restore();
      await page.getByLabel('Close page history').click();
      await expectReplaced(setting, page, request, OLD);
    }
    await setting.otherScreen.context().close();
  });
}

test('the server\'s word to start over comes long after the page has done so by itself: no second time, no question, and what was typed in between stays', async ({ page, browser, request }) => {
  let hold: Array<() => void> | null = null;
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    ws.connectToServer().onMessage((message) => {
      // Only of the session there is now. The next one gets everything at once.
      if (hold && ws === first) hold.push(() => ws.send(message));
      else ws.send(message);
    });
    first ??= ws;
  });
  let first: unknown;
  const setting = await typedOn(page, browser, request, 5_000);
  // Nothing typed here since the page was opened, or the comparison would ask: this window does not know what is stored.
  first = undefined;
  await page.reload();
  await untilOver(page, 'live');
  hold = [];
  await chooseOldest(page);
  await restoreHere(page);
  await page.getByLabel('Close page history').click();
  await expect.poll(() => shownLines(page), { timeout: 15_000 }).toEqual(OLD);
  await untilOver(page, 'live');
  await typeLine(page, 'typed in between');
  expect(hold.length, 'the word has been waiting').toBeGreaterThan(0);
  for (const send of hold) send();
  await expectReplaced(setting, page, request, [...OLD, 'typed in between']);
  await setting.otherScreen.context().close();
});

test('restored in this window, and the word to start over comes a moment after the answer: the page starts over once', async ({ page, browser, request }) => {
  let sessions = 0;
  let hold: Array<() => void> | null = null;
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    sessions += 1;
    const server = ws.connectToServer();
    const after = (send: () => void) => (hold ? hold.push(send) : send());
    server.onMessage((message) => void after(() => ws.send(message)));
    server.onClose((code, reason) => void after(() => void ws.close({ code: code === 1005 ? 1000 : code, reason })));
  });
  const setting = await typedOn(page, browser, request, 5_000);
  await chooseOldest(page);
  hold = [];
  const before = sessions;
  await restoreHere(page);
  await page.waitForTimeout(300);
  const waiting = hold;
  hold = null;
  for (const send of waiting) send();
  await expect.poll(() => shownLines(page)).toEqual(OLD);
  // Longer than the page waits for the word.
  await page.waitForTimeout(3_000);
  expect(sessions).toBe(before + 1);
  await page.getByLabel('Close page history').click();
  await expectReplaced(setting, page, request, OLD);
  await setting.otherScreen.context().close();
});

test('restored twice in a moment while a colleague types: no question here, and the colleague\'s word is in the history or asked about', async ({ page, browser, request }) => {
  const { plan, otherScreen, asked } = await typedOn(page, browser, request, 5_000);
  await chooseOldest(page);
  await typeLine(otherScreen, 'from a colleague');
  await restoreHere(page);
  await page.getByRole('listbox', { name: 'Version list' }).getByRole('option').last().click();
  await page.getByRole('button', { name: 'Restore this version' }).click();
  await restoreHere(page);
  await page.getByLabel('Close page history').click();
  await expect.poll(() => shownLines(page)).toEqual(OLD);
  // Longer than the page waits for the server's word.
  await page.waitForTimeout(3_000);
  await untilOver(page, 'live');
  await typeLine(page, 'and goes on');
  await expect.poll(() => storedLines(request, plan), { timeout: 10_000 }).toEqual([...OLD, 'and goes on']);
  expect(asked).not.toContain('the writer');
  if (asked.includes('the other one')) expect(await shownLines(otherScreen)).toContain('from a colleague');
  else await expectInHistory(request, plan, 'from a colleague');
  await otherScreen.context().close();
});

for (const [what, fail] of [
  ['the server refuses it', (route: Route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"test"}' })],
  ['there is no answer', (route: Route) => route.abort('internetdisconnected')],
] as const) {
  test(`restored in this window, and ${what}: the page stays as it is, live, and goes on being stored`, async ({ page, browser, request }) => {
    const setting = await typedOn(page, browser, request, 5_000);
    await chooseOldest(page);
    await page.route('**/restore', fail);
    await bodyOf(page).evaluate((el) => (el.id = 'the-same-editor'));
    await page.getByRole('button', { name: 'Confirm restore' }).click();
    await typeLine(page, 'typed after it');
    // Longer than the page waits for the server's word.
    await page.waitForTimeout(3_000);
    await expect(page.locator('#the-same-editor')).toBeVisible();
    await expectLines(request, setting.plan, [page, setting.otherScreen], [...OLD, TYPED, 'typed after it']);
    expect(setting.asked).toEqual([]);
    await setting.otherScreen.context().close();
  });
}

test('restored in this window, and the connection is lost before the answer: a word that never got to the server is asked about, and not saved over the restored page', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  const setting = await typedOn(page, browser, request, 5_000);
  net.stall();
  await typeLine(page, 'never got there');
  await chooseOldest(page);
  let restored = () => {};
  const isRestored = new Promise<void>((resolve) => (restored = resolve));
  let answer = () => {};
  const isAnswered = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/restore', async (route) => {
    const response = await route.fetch();
    restored();
    await isAnswered;
    await route.fulfill({ response });
  });
  const answered = page.waitForResponse(/\/restore$/);
  await page.getByRole('button', { name: 'Confirm restore' }).click();
  await isRestored;
  await net.drop('no live editing');
  await expect(page.getByText(QUESTION)).toBeVisible({ timeout: 15_000 });
  answer();
  await answered;
  net.restore();
  await expectAskedAndKept(setting, page, request, 'never got there');
  await setting.otherScreen.context().close();
});

test('restored in this window while the person is being asked about a word: the question stays, with the word', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  const setting = await typedOn(page, browser, request, 5_000);
  net.held = [];
  await typeLine(page, 'never got there');
  await restoreAs(request, setting.plan, setting.other);
  await expect(page.getByText(QUESTION)).toBeVisible({ timeout: 15_000 });
  await chooseOldest(page);
  await restoreHere(page);
  // Longer than the page waits for the server's word.
  await page.waitForTimeout(3_000);
  net.held = null;
  await expectAskedAndKept(setting, page, request, 'never got there');
  await setting.otherScreen.context().close();
});

test('restored in this window, and the person goes to another page before the answer: nothing happens to that page', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  const setting = await typedOn(page, browser, request, 5_000, 'owner');
  await chooseOldest(page);
  let answer = () => {};
  const isAnswered = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/restore', async (route) => {
    const response = await route.fetch();
    await isAnswered;
    await route.fulfill({ response });
  });
  const answered = page.waitForResponse(/\/restore$/);
  await page.getByRole('button', { name: 'Confirm restore' }).click();
  await clickInSidebar(page, 'Getting started');
  await expect(page.locator('.page-title-input')).toHaveValue('Getting started');
  await untilOver(page, 'live');
  const sessions = net.opened;
  answer();
  await answered;
  // Longer than the page waits for the server's word.
  await page.waitForTimeout(3_000);
  expect(net.opened, 'it did not start over').toBe(sessions);
  await setting.otherScreen.context().close();
});

test('restored in this window while REST saves the page: it is shown anew without a question, and typing goes on', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  const setting = await typedOn(page, browser, request, 5_000);
  await net.drop('no live editing');
  await untilOver(page, 'REST');
  await chooseOldest(page);
  await restoreHere(page);
  await page.getByLabel('Close page history').click();
  await untilOver(page, 'REST');
  await expect.poll(() => shownLines(page)).toEqual(OLD);
  await typeLine(page, 'and goes on');
  await passTimeUntil(page, async () => (await storedLines(request, setting.plan)).length > OLD.length); // a while, for the other one is live
  await expectLines(request, setting.plan, [page, setting.otherScreen], [...OLD, 'and goes on']);
  expect(setting.asked).toEqual([]);
  await setting.otherScreen.context().close();
});

// REST saves the page, and an earlier version is restored in this window. The page is shown anew at once, and takes the words
// along that the server does not have: they are asked about, or they are in the history. Never over the restored page.
for (const when of [
  'before the restore, and the server does not take them',
  'before the restore, in the last moment',
  'during the restore, some time before its answer',
  'during the restore, right before its answer',
] as const) {
  test(`REST saves the page, a version is restored in this window, and words are typed ${when}: they are asked about or in the history, and not saved over it`, async ({ page, browser, request }) => {
    const net = await Network.on(page);
    const setting = await typedOn(page, browser, request, 5_000);
    await net.drop('no live editing');
    await untilOver(page, 'REST');
    const saves = when.endsWith('take them') ? await failRequests(page, SAVES, 503, ['PATCH', 'POST']) : null;
    if (saves) {
      await typeLine(page, 'the last words');
      await expect.poll(() => saves.count()).toBeGreaterThan(0);
    }
    await chooseOldest(page);
    if (when.endsWith('last moment')) await typeLine(page, 'the last words');
    let restored = () => {};
    const isRestored = new Promise<void>((resolve) => (restored = resolve));
    let answer = () => {};
    const isAnswered = new Promise<void>((resolve) => (answer = resolve));
    await page.route('**/restore', async (route) => {
      const response = await route.fetch();
      restored();
      await isAnswered;
      await route.fulfill({ response });
    });
    const answered = page.waitForResponse(/\/restore$/);
    await page.getByRole('button', { name: 'Confirm restore' }).click();
    await isRestored;
    await saves?.stop();
    if (when.startsWith('during')) await typeLine(page, 'the last words');
    if (when.endsWith('some time before its answer')) await expect(page.getByText(QUESTION)).toBeVisible();
    answer();
    await answered;
    // The words are in the history either way, before the page is shown anew: whoever is asked has them there as well.
    await expect.poll(() => versionsHold(request, setting.plan, 'the last words'), { timeout: 15_000 }).toBe(true);
    // The server had them before the restore only when they were sent in the last moment. Only then is nobody asked.
    const isShown = async () => (await page.getByText(QUESTION).isVisible()) || (when.endsWith('last moment') && (await shownLines(page)).join() === OLD.join());
    await expect.poll(isShown, { timeout: 15_000 }).toBe(true);
    await page.waitForTimeout(3_000);
    expect(await storedLines(request, setting.plan), 'nothing is saved over the restored page').toEqual(OLD);
    if (await page.getByText(QUESTION).isVisible()) {
      expect(await shownLines(page)).toEqual([...OLD, TYPED, 'the last words']);
      await page.getByRole('button', { name: 'Keep mine' }).click();
      await expectLines(request, setting.plan, [page, setting.otherScreen], [...OLD, TYPED, 'the last words']);
    } else {
      expect(when).toContain('last moment');
      expect(await shownLines(page)).toEqual(OLD);
    }
    await setting.otherScreen.context().close();
  });
}

test('restored in this window while its connection hangs, and live editing does not start again: the words are asked about, and not saved over the restored page', async ({ page, browser, request }) => {
  const net = await Network.on(page);
  const setting = await typedOn(page, browser, request, 5_000);
  net.stall();
  await typeLine(page, 'never got there');
  await chooseOldest(page);
  await failRequests(page, TICKET, 404);
  await restoreHere(page);
  await expect(page.getByText(QUESTION)).toBeVisible({ timeout: 15_000 });
  expect(await shownLines(page)).toEqual([...OLD, TYPED, 'never got there']);
  await page.waitForTimeout(3_000);
  expect(await storedLines(request, setting.plan), 'nothing is saved over the restored page').toEqual(OLD);
  await setting.otherScreen.context().close();
});

test('an older version is restored by somebody else while a word is being typed: its writer is asked, and nobody else', async ({ page, browser, request }) => {
  const { plan, other, otherScreen, asked } = await typedOn(page, browser, request, 5_000);
  // For the page, the last letter stays just typed, however long the restore takes here.
  await page.clock.setFixedTime(await page.evaluate(() => Date.now()));
  await typeLine(page, 'in the middle of');
  // The server has it, so it will be in the history. That alone would be no reason to ask.
  await expect.poll(() => shownLines(otherScreen)).toEqual([...OLD, TYPED, 'in the middle of']);
  await restoreAs(request, plan, other);
  await expect(page.getByText(QUESTION)).toBeVisible();
  await page.clock.setSystemTime(new Date());
  expect(await shownLines(page)).toEqual([...OLD, TYPED, 'in the middle of']);
  await expect.poll(() => shownLines(otherScreen)).toEqual(OLD);
  await page.getByRole('button', { name: 'Keep mine' }).click();
  await expectLines(request, plan, [page, otherScreen], [...OLD, TYPED, 'in the middle of']);
  expect(new Set(asked)).toEqual(new Set(['the writer']));
  await otherScreen.context().close();
});

test('a word that never reached the server is asked about, also long after it was typed', async ({ page, browser, request }) => {
  let hears = true;
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (hears) server.send(message);
    });
  });
  const { plan, other, otherScreen } = await typedOn(page, browser, request, 5_000);
  hears = false;
  await typeLine(page, 'lost on the way');
  await page.waitForTimeout(3_000);
  await restoreAs(request, plan, other);
  hears = true;
  await expect(page.getByText(QUESTION)).toBeVisible();
  expect(await shownLines(page)).toEqual([...OLD, TYPED, 'lost on the way']);
  await expect.poll(() => shownLines(otherScreen)).toEqual(OLD);
  await otherScreen.context().close();
});

test('live editing does not come back after the restore: the restored page is shown over REST, without a question', async ({ page, browser, request }) => {
  let isAway = false;
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    if (isAway) return void ws.close({ code: 4000, reason: 'test: no live editing' });
    ws.connectToServer().onMessage((message) => {
      if (typeof message === 'string' && message.includes('"reload"')) isAway = true;
      ws.send(message);
    });
  });
  const { plan, other, otherScreen, asked } = await typedOn(page, browser, request, 5_000);
  await restoreAs(request, plan, other);
  await untilOver(page, 'REST');
  await expect.poll(() => shownLines(page)).toEqual(OLD);
  await typeLine(page, 'and goes on');
  await passTimeUntil(page, async () => (await storedLines(request, plan)).length > OLD.length); // a while, for the other one is live
  await expectLines(request, plan, [page, otherScreen], [...OLD, 'and goes on']);
  await expectInHistory(request, plan, TYPED);
  expect(asked).toEqual([]);
  await otherScreen.context().close();
});

test('an older server does not say what it had stored: the person is asked, as before', async ({ page, browser, request }) => {
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    ws.connectToServer().onMessage((message) => {
      if (typeof message !== 'string') return ws.send(message);
      const { stored, ...rest } = JSON.parse(message) as { stored?: string };
      ws.send(JSON.stringify(rest));
    });
  });
  const { plan, other, otherScreen } = await typedOn(page, browser, request, 5_000);
  await restoreAs(request, plan, other);
  await expect(page.getByText(QUESTION)).toBeVisible();
  expect(await shownLines(page)).toEqual([...OLD, TYPED]);
  expect(await storedLines(request, plan)).toEqual(OLD);
  await otherScreen.context().close();
});

test('the same page is open twice in one tab, and one of the two is closed with words the server has not taken: the person is asked about them', async ({ page, request }) => {
  const desk = await Desk.open(request);
  const db = await desk.database('Tasks');
  const id = await desk.row(db.id, 'A row');
  const content = [line('Keep this text'), { type: 'databaseView', attrs: { databaseId: db.id, viewId: null } }] as DocNode[];
  await desk.post('/blocks', { pageId: id, type: 'doc', content: JSON.stringify({ type: 'doc', content }) });
  const plan: SafePage = { id, title: 'A row', workspaceId: '', owner: desk.user };
  await loginViaUi(page, desk.user);
  await page.goto(`/page/${id}`);
  await untilOver(page, 'live');
  await expectEditable(page);

  // The table on the page of a row shows that row as well, and opens it beside itself. That one gets no live connection.
  await failRequests(page, TICKET, 404);
  const row = page.locator('.db-table-row').filter({ hasText: 'A row' });
  await row.hover();
  await row.locator('.db-row-open-btn').click();
  const beside = page.locator('.db-peek-panel .ProseMirror');
  await expect(beside).toHaveAttribute('contenteditable', 'true');
  const saves = await failRequests(page, SAVES, 503, ['PATCH', 'POST']);
  await beside.getByText('Keep this text').click();
  await page.keyboard.press('End');
  await page.keyboard.type(', and late words');
  await expect.poll(() => saves.count()).toBeGreaterThan(0);
  await page.locator('.db-peek-panel').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('.db-peek-panel')).toHaveCount(0);

  await saveOverRest(request, plan, [line('written by a job')]);
  await expect(page.getByText(QUESTION)).toBeVisible({ timeout: 20_000 });
  await expect(bodyOf(page).getByText('Keep this text, and late words')).toBeVisible();
  expect(await storedLines(request, plan)).toEqual(['written by a job']);
});
