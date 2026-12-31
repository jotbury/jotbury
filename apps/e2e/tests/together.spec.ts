import type { APIRequestContext, APIResponse, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { chooseWorkspaceMenuItem, newUser, serverHasGuests, type TestUser } from '../helpers.ts';
import { workspaceIdOf } from './editor-helpers.ts';
import {
  authz, bodyOf, clickInSidebar, expectEditable, expectFrozen, expectLines, failRequests, guestOnlyUser, holdRequest, line, loginGuest, memberOf, Network, newSafePage, openAs, passTimeUntil, putCaret,
  READS, type SafePage, saveOverRest, SAVES, shownLines, stopTime, storedDoc, storedLines, TICKET, typeAtEnd, untilOver,
} from './live-page.ts';
import { untilSlow } from './slow-page.ts';

// Letters that wait for a frozen page (type-ahead.ts), and what else can happen to the page just then: the person leaves it
// or logs out, or it gets a new document because it has become slow.

const TEXT = ['Keep this text', 'And this line'];
const CONFLICT = 'Someone else changed this page while you were editing.';

const WAYS: Array<[how: string, leave: (page: Page, next: SafePage) => Promise<unknown>]> = [
  ['the tab is closed', (page) => page.close()],
  ['a click on another page', (page, next) => clickInSidebar(page, next.title)],
  ['the Back button', (page) => page.goBack()],
  ['"Log out"', (page) => chooseWorkspaceMenuItem(page, 'Log out')],
];

/** `next` is on the screen, and `open` goes to `plan` from there, once `before` has been done. */
async function twoPages(page: Page, request: APIRequestContext) {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, TEXT.map(line));
  const next = await newSafePage(request, owner, [line('Another page')]);
  const net = await Network.on(page);
  const open = async (before?: () => unknown) => {
    await openAs(page, owner, next);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await before?.();
    await clickInSidebar(page, plan.title);
  };
  return { owner, plan, next, net, open };
}

/** Typed over REST, and more while the page is frozen on its way back to live editing; then the person leaves. */
async function leaveWhileHandedBack(page: Page, request: APIRequestContext, leave: (typeof WAYS)[number][1], typed = ', and more', stored = [TEXT[0], `${TEXT[1]} and this, and more`]): Promise<void> {
  const { plan, next, net, open } = await twoPages(page, request);
  await page.clock.install();
  await open();
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  await expectEditable(page);
  await net.drop('no live editing');
  await expectFrozen(page);
  await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
  const passTime = await stopTime(page);
  let asked = 0;
  let letIn = () => {};
  const through = new Promise<void>((resolve) => (letIn = resolve));
  await page.route(TICKET, async (route) => {
    asked += 1;
    await holdRequest(page, route.request(), through);
    await route.fallback();
  });
  await passTime(async () => asked > 0);
  net.restore();
  net.slow = [];
  await typeAtEnd(page, ' and this');
  letIn();
  await expectFrozen(page);
  await page.keyboard.type(typed);
  expect(await storedLines(request, plan)).toEqual(TEXT);
  await leave(page, next);
  await expectLines(request, plan, [], stored);
}

for (const [how, leave] of WAYS) {
  test(`${how} while a page is handed back to live editing: what was typed into the frozen text is stored, too`, async ({ page, request }) => {
    await leaveWhileHandedBack(page, request, leave);
  });

  test(`${how} while a page is handed back to live editing: a block of code typed into the frozen text is stored in the right order`, async ({ page, request }) => {
    await leaveWhileHandedBack(page, request, leave, '\n``` ab', [TEXT[0], `${TEXT[1]} and this`, 'ab']);
  });

  for (const over of ['live', 'REST'] as const) {
    test(`${how} before the text of the page has arrived over ${over}: the page stays as it is, whatever was typed`, async ({ page, request }) => {
      const { owner, plan, next, net, open } = await twoPages(page, request);
      const saves: string[] = [];
      await open(async () => {
        if (over === 'live') net.slow = [];
        else {
          await failRequests(page, TICKET, 404);
          await failRequests(page, READS, 503);
        }
        page.on('request', (sent) => SAVES.test(sent.url()) && saves.push(sent.method()));
      });
      await expect(page.locator('.page-title-input').first()).toHaveValue(plan.title);
      await bodyOf(page).click();
      await page.keyboard.type('abc');
      await expect(page.locator('.editor-body > textarea'), 'the letters wait').toHaveValue('abc');
      expect(await shownLines(page)).toEqual([]);
      await leave(page, next);
      const again = await (await page.context().browser()!.newContext()).newPage();
      await openAs(again, owner, plan);
      await untilOver(again, 'live');
      await expectLines(request, plan, [again], TEXT);
      expect(saves).toEqual([]);
      await again.context().close();
    });
  }
}

for (const [how, leave] of WAYS) {
  test(`${how} while the person has to choose between two versions: nothing is sent, and the text of the others stays`, async ({ page, request }) => {
    const { plan, next, net, open } = await twoPages(page, request);
    await page.clock.install();
    await open();
    await untilOver(page, 'live');
    await expectEditable(page);
    await typeAtEnd(page, ' and this');
    await net.drop();
    const theirs = [...TEXT, 'saved from outside'];
    await saveOverRest(request, plan, theirs.map(line));
    await page.clock.runFor(7_500);
    net.restore();
    await passTimeUntil(page, () => page.getByText(CONFLICT).isVisible());
    const saves: string[] = [];
    page.on('request', (sent) => SAVES.test(sent.url()) && saves.push(sent.method()));
    await leave(page, next);
    if (how === '"Log out"') await expect(page.getByPlaceholder('Email')).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await storedLines(request, plan)).toEqual(theirs);
    expect(saves).toEqual([]);
  });
}

test('... also in a browser that does not say when a field with the focus is taken off the screen', async ({ page, request }) => {
  // The standard does not ask for a `blur` event then. Chromium sends one, so this takes it away.
  await page.addInitScript(() => {
    const listen = HTMLTextAreaElement.prototype.addEventListener;
    HTMLTextAreaElement.prototype.addEventListener = function (this: HTMLTextAreaElement, type: string, ...more: unknown[]) {
      if (type !== 'blur') (listen as (...all: unknown[]) => void).call(this, type, ...more);
    } as typeof listen;
  });
  await leaveWhileHandedBack(page, request, (tab) => tab.goBack());
});

test('the browser may put the page away at any moment while REST takes over: the page keeps its text, and every letter is there once', async ({ page, request }) => {
  const { plan, net, open } = await twoPages(page, request);
  await open();
  await untilOver(page, 'live');
  await putCaret(page, TEXT[1], 'end');
  await page.keyboard.type(' one');
  await expectLines(request, plan, [page], [TEXT[0], `${TEXT[1]} one`]);
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type(' two');
  await page.evaluate(() => {
    const away = () => void window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    // Not for what the page does with the event itself: that would never end.
    const observer = new MutationObserver(() => {
      away();
      observer.takeRecords();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    // And between any two steps of the page: REST has the page a moment before its text is on the screen.
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      away();
      // Until the page can be typed in again. From there on every one of these is one more save of the same words, hundreds in a
      // second, and the server allows a person 300 requests in a minute.
      if (!document.querySelector('.ProseMirror[contenteditable="true"]')) return port2.postMessage(null);
      observer.disconnect();
      port1.close();
    };
    port2.postMessage(null);
  });
  await untilOver(page, 'REST');
  await page.keyboard.type(' three');
  await expectLines(request, plan, [page], [TEXT[0], `${TEXT[1]} one two three`]);
  await expect(page.getByText(CONFLICT)).toHaveCount(0);
});

test.describe('live', () => {
  async function live(page: Page, request: APIRequestContext) {
    const all = await twoPages(page, request);
    await all.open();
    await untilOver(page, 'live');
    await putCaret(page, TEXT[1], 'end');
    await page.keyboard.type(' one');
    await expectLines(request, all.plan, [page], [TEXT[0], `${TEXT[1]} one`]);
    return all;
  }
  /** What the server says when the page has become slow, and about two seconds later, when the new document is there. */
  const slow = (net: Network) => net.say({ type: 'readOnly', readOnly: true, renewing: true });
  const renewed = (net: Network) => net.say({ type: 'reload', reason: 'external_update' });

  test('a page gets a new document because it has become slow: what is typed meanwhile is kept, and the person goes on', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    renewed(net);
    await expectEditable(page);
    await page.keyboard.type(' three');
    await expectLines(request, plan, [page], [TEXT[0], `${TEXT[1]} one two three`]);
  });

  test('"Log out" while a page gets a new document: what was typed meanwhile is stored first', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    await chooseWorkspaceMenuItem(page, 'Log out');
    renewed(net);
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one two`]);
  });

  test('"Log out" while a page gets a new document, and the person goes on typing: that is stored first as well', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await bodyOf(page).getByText(TEXT[0]).click();
    await page.keyboard.type('typed late');
    renewed(net);
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    const [first, second] = await storedLines(request, plan);
    expect(first).toContain('typed late');
    expect(second).toBe(`${TEXT[1]} one two`);
  });

  test('"Log out" while the connection is lost, and it is back a moment later: what was typed meanwhile is stored first', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    await net.drop('no live editing');
    await expectFrozen(page);
    await page.keyboard.type(' two');
    net.restore();
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one two`]);
  });

  test('"Log out" while the connection is lost and stays lost: the person is signed out all the same', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    await net.drop('no live editing');
    await expectFrozen(page);
    await page.keyboard.type(' two');
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one`]);
  });

  test('the new document is long in coming: what is typed meanwhile is kept, and the person goes on', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    // The server goes on trying, and says nothing about it (rooms.ts, renewDocument).
    await page.waitForTimeout(8_000);
    await expectFrozen(page);
    await page.keyboard.type(' three');
    renewed(net);
    await expectEditable(page);
    await page.keyboard.type(' four');
    await expectLines(request, plan, [page], [TEXT[0], `${TEXT[1]} one two three four`]);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  for (const over of ['live', 'REST'] as const) {
    test(`the connection is lost while a page is to get a new document, and it goes on over ${over}: what was typed is in its place, and the person goes on`, async ({ page, request }) => {
      const { plan, net } = await live(page, request);
      await putCaret(page, TEXT[0], 'end');
      slow(net);
      await expectFrozen(page);
      await page.keyboard.type(' two');
      await net.drop('no live editing');
      await page.keyboard.type(' three');
      if (over === 'live') net.restore();
      await untilOver(page, over);
      await expectEditable(page);
      await page.keyboard.type(' four');
      await expectLines(request, plan, [page], [`${TEXT[0]} two three four`, `${TEXT[1]} one`]);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
    });
  }

  const ENDS: Array<[what: string, end: (request: APIRequestContext, owner: TestUser, plan: SafePage, theirs: TestUser) => Promise<APIResponse>]> = [
    ['the page is locked', (request, owner, plan) => request.patch(`/api/pages/${plan.id}`, { headers: authz(owner), data: { locked: true } })],
    [
      'somebody may only read any more',
      async (request, owner, plan, { userId }) =>
        request.patch(`/api/workspaces/${await workspaceIdOf(request, owner)}/members/${userId}`, { headers: authz(owner), data: { role: 'viewer' } }),
    ],
  ];
  // The right to write ends while words are on their way: not stored, still on the screen to be copied, and the question.
  // The first one is as it was before a page could get a new document. A lock asks every browser for its last words first.
  for (const [[what, end], renewing] of [[ENDS[1], false], [ENDS[1], true], [ENDS[0], true]] as const) {
    test(`${what}${renewing ? ' while the page gets a new document' : ''}: nothing more is stored, it cannot be typed in, and the words stay on the screen`, async ({ page, browser, request }) => {
      const { owner, plan } = await twoPages(page, request);
      const theirs = await (await browser.newContext()).newPage();
      const net = await Network.on(theirs);
      const ed = await memberOf(request, plan, 'editor', 'Ed Editor');
      await openAs(theirs, ed, plan);
      await untilOver(theirs, 'live');
      await putCaret(theirs, TEXT[1], 'end');
      if (renewing) {
        slow(net);
        await expectFrozen(theirs);
      } else net.held = [];
      await theirs.keyboard.type(' two');
      const ended = await end(request, owner, plan, ed);
      expect(ended.ok(), await ended.text()).toBeTruthy();
      const left = [TEXT[0], `${TEXT[1]} two`];
      await expect.poll(() => shownLines(theirs)).toEqual(left);
      await expectFrozen(theirs);
      await theirs.keyboard.type(' three');
      for (const send of net.held?.splice(0) ?? []) send();
      net.held = null;
      renewed(net);
      await expect(theirs.getByText(CONFLICT)).toBeVisible();
      await expectFrozen(theirs);
      expect(await shownLines(theirs)).toEqual(left);
      expect(await storedLines(request, plan)).toEqual(TEXT);
      await theirs.context().close();
    });
  }

  for (const [what, end] of ENDS) {
    test(`${what}, and everything they typed was stored long ago, also a line that somebody else has changed since: they notice nothing but that they cannot type`, async ({ page, browser, request }) => {
      const { owner, plan, open } = await twoPages(page, request);
      const theirs = await (await browser.newContext()).newPage();
      const net = await Network.on(theirs);
      const ed = await memberOf(request, plan, 'editor', 'Ed Editor');
      await openAs(theirs, ed, plan);
      await untilOver(theirs, 'live');
      await open();
      await untilOver(page, 'live');
      await putCaret(theirs, TEXT[1], 'end');
      await theirs.keyboard.type(' two');
      await expect.poll(() => shownLines(page)).toEqual([TEXT[0], `${TEXT[1]} two`]);
      await putCaret(page, `${TEXT[1]} two`, 'end');
      await page.keyboard.type(' three');
      const left = [TEXT[0], `${TEXT[1]} two three`];
      await expect.poll(() => storedLines(request, plan)).toEqual(left);
      await expect.poll(() => shownLines(theirs)).toEqual(left);
      const { opened } = net;
      await bodyOf(theirs).evaluate((body) => Object.assign(body, { isTheSame: true }));
      expect((await end(request, owner, plan, ed)).ok()).toBeTruthy();
      await expectFrozen(theirs);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(net.opened).toBe(opened);
      expect(await bodyOf(theirs).evaluate((body) => 'isTheSame' in body)).toBe(true);
      await expect(theirs.getByText(CONFLICT)).toBeHidden();
      expect(await shownLines(theirs)).toEqual(left);
      await theirs.context().close();
    });
  }

  // The server says so 1.5 s before it makes the new document, and takes in what arrives until then.
  for (const [how, leave] of WAYS) {
    for (const [typed, stored] of [[' two', [TEXT[0], `${TEXT[1]} two`]], ['\n``` ab', [...TEXT, 'ab']]] as const) test(`${how} after the page was told that it gets a new document: what was typed by then is stored (${JSON.stringify(typed)})`, async ({ page, browser, request }) => {
      test.setTimeout(90_000);
      // Without a test network: what a tab sends in its last moment does not get through one.
      const owner = await newUser(request, 'Olive Owner');
      const next = await newSafePage(request, owner, [line('Another page')]);
      const plan = await newSafePage(request, owner, TEXT.map(line));
      await openAs(page, owner, next);
      await clickInSidebar(page, plan.title);
      await untilOver(page, 'live');
      const eves = await (await browser.newContext()).newPage();
      const evesNet = await Network.on(eves);
      await openAs(eves, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
      await untilOver(eves, 'live');
      await expectEditable(page);
      await putCaret(page, TEXT[1], 'end');
      await untilSlow(evesNet, page);
      await page.keyboard.type(typed);
      await leave(page, next);
      await expectLines(request, plan, [], [...stored]);
      await eves.context().close();
    });
  }

  for (const when of ['before', 'after'] as const) {
    test(`a word selected ${when} the page is told that it gets a new document is typed over, letter by letter until long after that: every letter is there once, and nothing else is gone`, async ({ page, browser, request }) => {
      test.setTimeout(90_000);
      const { plan, net, open } = await twoPages(page, request);
      await open();
      await untilOver(page, 'live');
      const eves = await (await browser.newContext()).newPage();
      const evesNet = await Network.on(eves);
      await openAs(eves, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
      await untilOver(eves, 'live');
      await expectEditable(page);
      const select = () => bodyOf(page).getByText(TEXT[0]).dblclick({ position: { x: 10, y: 10 } });
      const { opened } = net;
      if (when === 'before') await select();
      await untilSlow(evesNet, page);
      if (when === 'after') await select();
      expect(await page.evaluate(() => window.getSelection()!.toString().trim())).toBe('Keep');
      let typed = '';
      // One letter after the other, as somebody types who does not look: on through the change, and a while after it.
      for (let after = 0; after < 20; after += net.opened > opened ? 1 : 0) {
        const letter = String.fromCharCode(97 + (typed.length % 26));
        await page.keyboard.type(letter);
        typed += letter;
        await page.waitForTimeout(40);
      }
      await expectLines(request, plan, [page], [`${typed} this text`, TEXT[1]]);
      await expect(page.getByText(CONFLICT)).toHaveCount(0);
      await eves.context().close();
    });
  }

  // `changed`: by somebody else in the last moment, so this window sees it in the new document only.
  for (const [what, change, first, second] of [
    ['it is still selected', null, TEXT[0], 'And  line one'],
    ['not when somebody else has written in another line: there is a caret behind it', async (theirs: Page) => {
      await putCaret(theirs, TEXT[0], 'start');
      await theirs.keyboard.type('Somebody ');
    }, `Somebody ${TEXT[0]}`, 'And thi line one'],
    ['not when somebody else has written in the same line: there is a caret behind it', async (theirs: Page) => {
      await putCaret(theirs, `${TEXT[1]} one`, 'end');
      await theirs.keyboard.type(' Somebody');
    }, TEXT[0], 'And thi line one Somebody'],
    ['not when somebody else has made a line bold: there is a caret behind it', async (theirs: Page) => {
      await bodyOf(theirs).getByText(TEXT[0]).click({ clickCount: 3 });
      await theirs.keyboard.press('ControlOrMeta+b');
      await expect(bodyOf(theirs).locator('strong')).toHaveCount(1);
    }, TEXT[0], 'And thi line one'],
  ] as const) {
    test(`a word is selected while the page gets a new document, and then the person presses Backspace: ${what}`, async ({ page, browser, request }) => {
      const { plan, net } = await live(page, request);
      const theirs = await (await browser.newContext()).newPage();
      await openAs(theirs, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
      await untilOver(theirs, 'live');
      const selected = () => page.evaluate(() => window.getSelection()!.toString());
      // The word 'this'.
      await putCaret(page, `${TEXT[1]} one`, 'end');
      for (let i = 0; i < ' line one'.length; i++) await page.keyboard.press('ArrowLeft');
      for (let i = 0; i < 'this'.length; i++) await page.keyboard.press('Shift+ArrowLeft');
      await expect.poll(selected).toBe('this');
      slow(net);
      await expectFrozen(page);
      // The change comes with the new document, not before it.
      net.stall();
      const stored = async () => JSON.stringify(await storedDoc(request, plan));
      const before = await stored();
      await change?.(theirs);
      await expect.poll(async () => (await shownLines(theirs))[0]).toBe(first);
      if (change) await expect.poll(stored).not.toBe(before);
      renewed(net);
      await expectEditable(page);
      await expect.poll(async () => (await shownLines(page))[0]).toBe(first);
      expect(await selected(), 'on the screen').toBe(change ? '' : 'this');
      await page.keyboard.press('Backspace');
      await expectLines(request, plan, [page, theirs], [first, second]);
      await theirs.context().close();
    });
  }

  /** The browser has been told to start over, and the new document is still on its way until `arrive` is called. */
  function between(net: Network) {
    net.slow = [];
    renewed(net);
    return () => {
      const { slow: waiting } = net;
      net.slow = null;
      for (const send of waiting!) send();
    };
  }

  for (const [how, leave] of WAYS.slice(1)) {
    test(`${how} when the old document of a page is gone and the new one is not here yet: what was typed is stored, once`, async ({ page, request }) => {
      const { plan, next, net } = await live(page, request);
      const { opened } = net;
      slow(net);
      await expectFrozen(page);
      await page.keyboard.type(' two');
      const arrive = between(net);
      await expect.poll(() => net.opened).toBe(opened + 1);
      await page.keyboard.type(' three');
      await leave(page, next);
      await expect.poll(() => net.slow!.length).toBeGreaterThan(0);
      expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one`]);
      arrive();
      await expectLines(request, plan, [], [TEXT[0], `${TEXT[1]} one two three`]);
    });
  }

  for (const [how, leave] of [WAYS[0], WAYS[3]]) {
    test(`${how} when the old document of a page is gone and the new one does not come: what was typed is in the history of the page, once, and not on the page`, async ({ page, request }) => {
      const { plan, next, net } = await live(page, request);
      const { opened } = net;
      slow(net);
      await expectFrozen(page);
      await page.keyboard.type(' two');
      between(net);
      await expect.poll(() => net.opened).toBe(opened + 1);
      await page.keyboard.type(' three');
      await leave(page, next);
      const versions = `/api/pages/${plan.id}/versions`;
      const read = async (path: string) => (await request.get(path, { headers: authz(plan.owner) })).json();
      const withWords = async () => {
        const { items } = (await read(versions)) as { items: Array<{ id: string }> };
        const texts = await Promise.all(items.map(async ({ id }) => JSON.stringify(await read(`${versions}/${id}`))));
        return texts.filter((text) => text.includes(`${TEXT[1]} one two three`)).length;
      };
      await expect.poll(withWords).toBe(1);
      expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one`]);
    });
  }

  for (const [how, leave] of WAYS.slice(1, 3)) {
    test(`${how} when the server has just closed the old document, and the browser does not know it yet: what was typed is stored, once`, async ({ page, request }) => {
      const { plan, next, net } = await live(page, request);
      slow(net);
      await expectFrozen(page);
      await page.keyboard.type(' two');
      net.stall();
      await leave(page, next);
      await expectLines(request, plan, [], [TEXT[0], `${TEXT[1]} one two`]);
    });
  }

  test('"Log out" when the server is about to close the old document: what was typed goes into the new one, not into the one that nobody reads any more', async ({ page, request }) => {
    const { plan, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    net.stall();
    await chooseWorkspaceMenuItem(page, 'Log out');
    // Really another document, which shares nothing with the old one.
    await saveOverRest(request, plan, [line('Another first line'), line(`${TEXT[1]} one`)]);
    renewed(net);
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    expect(await storedLines(request, plan)).toEqual(['Another first line', `${TEXT[1]} one two`]);
  });

  test('"Sign out" of a guest when the old document of a page is gone and the new one is not here yet: what was typed is stored, once', async ({ page, request }) => {
    const owner = await newUser(request, 'Olive Owner');
    test.skip(!(await serverHasGuests(request, owner)), 'guests are off on this server');
    const plan = await newSafePage(request, owner, TEXT.map(line));
    const guest = await guestOnlyUser(request, owner, plan.id, 'editor', 'Gus Guest');
    const net = await Network.on(page);
    await page.goto('/');
    await loginGuest(page, guest);
    await page.getByLabel('Shared with me').getByText(plan.title).click();
    await untilOver(page, 'live');
    await putCaret(page, TEXT[1], 'end');
    const { opened } = net;
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' one');
    const arrive = between(net);
    await expect.poll(() => net.opened).toBe(opened + 1);
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect.poll(() => net.slow!.length).toBeGreaterThan(0);
    expect(await storedLines(request, plan)).toEqual(TEXT);
    arrive();
    await expect(page.getByPlaceholder('Email')).toBeVisible();
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one`]);
  });

  for (const [how, leave] of WAYS.slice(1, 3)) {
    test(`${how} when what was typed is in the new document, and has not reached the server: it is stored, once`, async ({ page, request }) => {
      const { plan, next, net } = await live(page, request);
      slow(net);
      await expectFrozen(page);
      await page.keyboard.type(' two');
      const { answers } = net;
      const arrive = between(net);
      // The whole new document waits, not only the server's question: the browser has asked for it, so `late` does not hold that up.
      await expect.poll(() => net.answers).toBeGreaterThan(answers);
      // From now on what the browser sends is on its way, and gone with this connection.
      net.late = 600_000;
      arrive();
      await expect.poll(() => shownLines(page)).toEqual([TEXT[0], `${TEXT[1]} one two`]);
      await expectEditable(page);
      net.stall();
      net.late = 0;
      await leave(page, next);
      await expectLines(request, plan, [], [TEXT[0], `${TEXT[1]} one two`]);
    });
  }

  for (const when of ['before the new document is here', 'right after it is here'] as const) {
    test(`somebody may only read any more, ${when}: the words typed meanwhile are not stored, stay on the screen, and are asked about`, async ({ page, request }) => {
      const { owner, plan, net } = await twoPages(page, request);
      const ed = await memberOf(request, plan, 'editor', 'Ed Editor');
      await openAs(page, ed, plan);
      await untilOver(page, 'live');
      await putCaret(page, TEXT[1], 'end');
      const { opened } = net;
      slow(net);
      await expectFrozen(page);
      await page.keyboard.type(' two');
      if (when === 'right after it is here') {
        // The letters are there, and are stopped on their way.
        net.held = [];
        renewed(net);
        await expect.poll(() => net.held!.length).toBeGreaterThan(0);
        expect((await ENDS[1][1](request, owner, plan, ed)).ok()).toBeTruthy();
        net.letGo();
      } else {
        const arrive = between(net);
        await expect.poll(() => net.opened).toBe(opened + 1);
        await expect.poll(() => net.slow!.length).toBeGreaterThan(0);
        expect((await ENDS[1][1](request, owner, plan, ed)).ok()).toBeTruthy();
        arrive();
      }
      await expect(page.getByText(CONFLICT)).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => shownLines(page)).toEqual([TEXT[0], `${TEXT[1]} two`]);
      await expectFrozen(page);
      expect(await storedLines(request, plan)).toEqual(TEXT);
    });
  }

  test('the person leaves before the new document is here, and the server cannot be reached for a while: what was typed is stored once it can, and is on the page when they are back', async ({ page, request }) => {
    const { plan, next, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    net.stall();
    await net.drop('offline');
    await clickInSidebar(page, next.title);
    await expect(page.locator('.page-title-input')).toHaveValue(next.title);
    await page.waitForRequest(/\/api\/pages\/[^/]+\/blocks/);
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `${TEXT[1]} one`]);
    net.restore();
    await expectLines(request, plan, [], [TEXT[0], `${TEXT[1]} one two`]);
    await clickInSidebar(page, plan.title);
    await expectEditable(page);
    await expectLines(request, plan, [page], [TEXT[0], `${TEXT[1]} one two`]);
    await expect(page.getByText(CONFLICT)).toHaveCount(0);
  });

  test('the person leaves before the new document is here, and somebody else has the page open: they get the words, do not start over, and see nobody come', async ({ page, browser, request }) => {
    const { plan, next, net } = await live(page, request);
    const theirs = await (await browser.newContext()).newPage();
    const theirNet = await Network.on(theirs);
    await openAs(theirs, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
    await untilOver(theirs, 'live');
    const olive = theirs.locator('.collab-peers');
    await expect(olive).toBeVisible();
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    let letIn = () => {};
    const through = new Promise<void>((resolve) => (letIn = resolve));
    await page.route(TICKET, async (route) => {
      if (route.request().postDataJSON().pageId === plan.id) await through;
      await route.fallback();
    });
    net.stall();
    await clickInSidebar(page, next.title);
    await expect(olive).toBeHidden({ timeout: 40_000 });
    await theirs.evaluate(() => {
      const look = () => {
        if (document.querySelector('.collab-peers, .collaboration-cursor__label')) document.body.dataset.came = 'yes';
      };
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true });
    });
    letIn();
    await expectLines(request, plan, [theirs], [TEXT[0], `${TEXT[1]} one two`]);
    expect(await theirs.evaluate(() => document.body.dataset.came)).toBeUndefined();
    expect(theirNet.opened).toBe(1);
    await theirs.context().close();
  });

  test('the person leaves before the new document is here, and somebody else types in that very line of the same document: the page has both, once', async ({ page, browser, request }) => {
    const { plan, next, net } = await live(page, request);
    const theirs = await (await browser.newContext()).newPage();
    await openAs(theirs, await memberOf(request, plan, 'editor', 'Eve Editor'), plan);
    await untilOver(theirs, 'live');
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    net.stall();
    await putCaret(theirs, `${TEXT[1]} one`, 'start');
    await theirs.keyboard.type('Eve: ');
    await expect.poll(() => storedLines(request, plan)).toEqual([TEXT[0], `Eve: ${TEXT[1]} one`]);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await expectLines(request, plan, [theirs], [TEXT[0], `Eve: ${TEXT[1]} one two`]);
    await theirs.context().close();
  });

  test('the person leaves before the new document is here, and the page is saved with another text in that very line: that stays, and the person is asked when they are back', async ({ page, request }) => {
    const { plan, next, net } = await live(page, request);
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    net.stall();
    // A save from outside: this page gets a document that shares nothing with the old one.
    await saveOverRest(request, plan, [line(TEXT[0]), line(`Eve: ${TEXT[1]}`)]);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await clickInSidebar(page, plan.title);
    await expect(page.getByText(CONFLICT)).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await shownLines(page))[1]).toBe(`${TEXT[1]} one two`);
    expect(await storedLines(request, plan)).toEqual([TEXT[0], `Eve: ${TEXT[1]}`]);
  });

  test('the person leaves before the new document is here, and logs out while the words still wait: nothing is sent in the name of the next one', async ({ page, request }) => {
    const { plan, next, net } = await live(page, request);
    const eve = await memberOf(request, plan, 'editor', 'Eve Editor');
    slow(net);
    await expectFrozen(page);
    await page.keyboard.type(' two');
    net.stall();
    await net.drop('no live editing');
    const reads = await failRequests(page, READS, 503);
    await clickInSidebar(page, next.title);
    await expect.poll(() => reads.count()).toBeGreaterThan(0);
    await chooseWorkspaceMenuItem(page, 'Log out');
    await expect(page.getByPlaceholder('Email')).toBeVisible({ timeout: 10_000 });
    await reads.stop();
    net.restore();
    await openAs(page, eve, plan);
    await untilOver(page, 'live');
    await typeAtEnd(page, ' by Eve');
    await expectLines(request, plan, [page], [TEXT[0], `${TEXT[1]} one by Eve`]);
  });

  for (const over of ['a new document', 'REST'] as const) {
    for (const when of ['while nobody can type', 'afterwards'] as const) {
      test(`everything is selected with Cmd+A, the page goes on with ${over}, and a letter is typed ${when}: it takes the place of all, and one undo brings all of it back`, async ({ page, request }) => {
        const { plan, net } = await live(page, request);
        const all = [TEXT[0], `${TEXT[1]} one`];
        await page.keyboard.press('ControlOrMeta+a');
        if (over === 'REST') await net.drop('no live editing');
        else slow(net);
        await expectFrozen(page);
        if (when === 'while nobody can type') await page.keyboard.type('x');
        if (over === 'REST') await untilOver(page, 'REST');
        else renewed(net);
        await expectEditable(page);
        await expect(bodyOf(page)).toBeFocused();
        if (when === 'afterwards') await page.keyboard.type('x');
        await expectLines(request, plan, [page], ['x']);
        await page.keyboard.press('ControlOrMeta+z');
        await expectLines(request, plan, [page], all);
      });
    }
  }

  /**
   * Somebody opens a page while it is getting its new document, and is told so with the first word of the server. `before`:
   * what they do while its text is still on its way. Changed in the browser and not on the way, because what a tab sends in its
   * last moment does not get through a test network.
   */
  async function openWhileRenewing(page: Page, request: APIRequestContext, before?: () => Promise<unknown>) {
    await page.addInitScript(() => {
      const { get } = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data')!;
      Object.defineProperty(MessageEvent.prototype, 'data', {
        get(this: MessageEvent) {
          const data: unknown = get!.call(this);
          if (typeof data !== 'string' || !data.includes('"ready"') || !('renews' in window)) return data;
          return JSON.stringify({ ...(JSON.parse(data) as object), readOnly: true, renewing: true });
        },
      });
    });
    const owner = await newUser(request, 'Olive Owner');
    const plan = await newSafePage(request, owner, TEXT.map(line));
    const next = await newSafePage(request, owner, [line('Another page')]);
    const ed = await memberOf(request, plan, 'editor', 'Ed Editor');
    await openAs(page, ed, next);
    await untilOver(page, 'live');
    await page.evaluate(() => Object.assign(window, { renews: true }));
    let letIn = () => {};
    const through = new Promise<void>((resolve) => (letIn = resolve));
    await page.route(TICKET, async (route) => {
      await through;
      await route.fallback();
    });
    await clickInSidebar(page, plan.title);
    await expect(page.locator('.page-title-input')).toHaveValue(plan.title);
    await expectFrozen(page);
    await before?.();
    letIn();
    // The live document has arrived, and nobody can type.
    await expect.poll(() => bodyOf(page).evaluate((el) => {
      const { editor } = el as unknown as { editor?: { extensionManager: { extensions: Array<{ name: string; options: { document: { getXmlFragment(name: string): { length: number } } } }> } } };
      return editor?.extensionManager.extensions.find(({ name }) => name === 'collaboration')?.options.document.getXmlFragment('default').length;
    }), { timeout: 15_000 }).toBe(TEXT.length);
    await expect.poll(() => shownLines(page)).toEqual(TEXT);
    await expectFrozen(page);
    return { owner, plan, next, ed };
  }
  async function typeBehindLastLetter(page: Page, typed: string): Promise<void> {
    const last = bodyOf(page).getByText(TEXT[1]);
    await last.click({ position: { x: (await last.boundingBox())!.width - 5, y: 10 } });
    await page.keyboard.type(typed);
  }

  for (const [how, leave] of WAYS) {
    test(`${how} by somebody who has opened the page while it is getting a new document: what they typed is stored`, async ({ page, request }) => {
      const { plan, next } = await openWhileRenewing(page, request);
      await typeBehindLastLetter(page, ' two');
      expect(await storedLines(request, plan)).toEqual(TEXT);
      await leave(page, next);
      await expectLines(request, plan, [], [TEXT[0], `${TEXT[1]} two`]);
    });
  }

  test('typed before the text of a page has arrived that is getting a new document, and the person leaves: it is stored in front', async ({ page, request }) => {
    const { plan, next } = await openWhileRenewing(page, request, async () => {
      await bodyOf(page).click();
      await page.keyboard.type('So: ');
    });
    await clickInSidebar(page, next.title);
    await expectLines(request, plan, [], [`So: ${TEXT[0]}`, TEXT[1]]);
  });

  test('somebody opens a page that is getting a new document, types, and may only read any more: nothing is stored, also when they leave', async ({ page, request }) => {
    const { owner, plan, next, ed } = await openWhileRenewing(page, request);
    await typeBehindLastLetter(page, ' two');
    await page.evaluate(() => delete (window as { renews?: boolean }).renews);
    expect((await ENDS[1][1](request, owner, plan, ed)).ok()).toBeTruthy();
    // Out of the field, on the screen to be copied, and the person hears that they are not stored.
    await expect(page.getByText(CONFLICT)).toBeVisible();
    await expect.poll(() => shownLines(page)).toEqual([TEXT[0], `${TEXT[1]} two`]);
    await expectFrozen(page);
    await clickInSidebar(page, next.title);
    await expect.poll(() => shownLines(page)).toEqual(['Another page']);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await storedLines(request, plan)).toEqual(TEXT);
  });
});

/** A live page whose connection was just lost: it takes no letters until it is live again. */
async function cutOff(page: Page, request: APIRequestContext) {
  const { plan, net, open } = await twoPages(page, request);
  await open();
  await untilOver(page, 'live');
  await expectEditable(page);
  await net.drop('no live editing');
  await expectFrozen(page);
  return { plan, net };
}

// A Mac sends these for Ctrl+click: the first button, and the menu before the button is up. By hand, so it runs everywhere.
async function ctrlClickOnAMac(page: Page, text: string): Promise<void> {
  const target = bodyOf(page).getByText(text);
  const { x, y, height } = (await target.boundingBox())!;
  const at = { button: 0, ctrlKey: true, clientX: x + 20, clientY: y + height / 2 };
  await target.dispatchEvent('mousedown', at);
  await target.dispatchEvent('contextmenu', at);
  await expect(page.locator('.context-menu-item:focus')).toHaveCount(1); // the button is down for longer than this takes
  await target.dispatchEvent('mouseup', at);
}

const CLICKS = [
  ['Ctrl+click on a Mac', ctrlClickOnAMac],
  ['the right mouse button', (page: Page, text: string) => bodyOf(page).getByText(text).click({ button: 'right' })],
] as const;

for (const [how, open] of CLICKS) {
  test(`the menu of ${how} on a page that takes no letters yet has the keyboard, and what is typed after it is closed does not land in the text`, async ({ page, request }) => {
    const { plan, net } = await cutOff(page, request);
    await open(page, TEXT[1]);
    const inUse = page.locator('.context-menu-item:focus');
    await expect(inUse).toHaveCount(1);
    const first = await inUse.innerText();
    await page.keyboard.press('ArrowDown');
    await expect(inUse).not.toHaveText(first);
    await page.keyboard.press('Escape');
    await expect(page.locator('.context-menu-item')).toHaveCount(0);
    await page.keyboard.type('X');
    await expect(page.locator('.editor-body > textarea')).toHaveCount(0);
    net.restore();
    await untilOver(page, 'live');
    await expectEditable(page);
    expect((await shownLines(page)).join()).not.toContain('X');
    expect((await storedLines(request, plan)).join()).not.toContain('X');
  });
}

test('an ordinary click on a page that takes no letters yet still takes what is typed', async ({ page, request }) => {
  const { plan, net } = await cutOff(page, request);
  await bodyOf(page).getByText(TEXT[1]).click();
  await expect(page.locator('.editor-body > textarea')).toBeFocused();
  await page.keyboard.type('X');
  net.restore();
  await untilOver(page, 'live');
  await expect.poll(async () => (await storedLines(request, plan))[1]).toContain('X');
});
