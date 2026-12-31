import type { Browser, Page } from '@playwright/test';
import { loginViaUi, newUser, serverHasGuests } from '../helpers.ts';
import { expect, test } from './fixtures.ts';
import {
  authz, bodyOf, clickInSidebar, expectEditable, expectFrozen, expectLines, guestOf, line, memberOf, Network, newSafePage, openAs, putCaret, removeLines, SAVES, saveOverRest, saveStatus, shownLines, storedDoc, storedLines, TICKET, untilOver, untilSavedBesideOthers,
  type SafePage,
} from './live-page.ts';

// Letters typed while the body of a page cannot be typed in for a moment: while it is being opened, and while it changes
// over from one editor to the next. The tests hold those moments open, so that the letters fall into them for certain.

type Request = Parameters<typeof newUser>[0];
const TEXT = ['First line', 'Last line'];
const title = (page: Page) => page.locator('.page-title-input').first();
/** The field that takes the keys meanwhile. */
const field = (page: Page) => page.locator('.editor-body > textarea');
/** Within less than the 3 s after which a page that cannot be drawn is waited for no longer. */
const caretInBody = (page: Page) => expect(bodyOf(page)).toBeFocused({ timeout: 2_000 });

/** The page is opened, and its document waits on the way until `arrive` is called. */
async function opening(page: Page, request: Request, content = TEXT.map(line) as Parameters<typeof newSafePage>[2]) {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, content);
  const net = await Network.on(page);
  net.slow = [];
  await openAs(page, ann, plan);
  await expect.poll(() => net.opened).toBe(1);
  await expect(bodyOf(page)).toBeVisible();
  await expectFrozen(page);
  const arrive = async () => {
    for (const send of net.slow!.splice(0)) send();
    net.slow = null;
    await expectEditable(page);
  };
  return { ann, plan, net, arrive };
}

/** The page is live, with the caret at the end of `at`. */
async function live(page: Page, request: Request, content = TEXT.map(line), at = 'Last line') {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, content);
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await untilOver(page, 'live');
  await putCaret(page, at, 'end');
  return { ann, plan, net };
}
/** ... and its connection is lost. */
async function dropped(page: Page, request: Request, ...rest: [Parameters<typeof live>[2]?, string?]) {
  const all = await live(page, request, ...rest);
  await all.net.drop('no live editing');
  await expectFrozen(page);
  return all;
}
/** ... and REST has taken over, 5 s later. */
async function onRest(page: Page, request: Request) {
  const all = await dropped(page, request);
  await untilOver(page, 'REST');
  return all;
}

for (const [what, content, lines] of [['an empty page', null, ['abcdef']], ['a page with text', TEXT.map(line), ['abcdefFirst line', 'Last line']]] as const) {
  for (const way of ['a click into the body', 'Enter in the title'] as const) {
    test(`${what} is being opened, ${way}: every letter is in the body`, async ({ page, request }) => {
      const { plan, arrive } = await opening(page, request, content as Parameters<typeof newSafePage>[2]);
      if (way === 'a click into the body') await bodyOf(page).click();
      else {
        await title(page).click();
        await page.keyboard.press('Enter');
      }
      await page.keyboard.type('abc', { delay: 30 });
      expect(await shownLines(page), 'nothing is written before the page is there').toEqual([]);
      await arrive();
      await page.keyboard.type('def', { delay: 30 });
      await expectLines(request, plan, [page], lines as unknown as string[]);
      await expect(title(page)).toHaveValue(plan.title);
      await caretInBody(page);
    });
  }
}

test('typed without a pause through the moment a page goes live: every letter once and in order', async ({ page, request }) => {
  const letters = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const { plan, arrive } = await opening(page, request, null);
  await title(page).click();
  await page.keyboard.press('Enter');
  const typing = (async () => {
    for (const letter of letters) await page.keyboard.press(letter);
  })();
  await page.waitForTimeout(25);
  await arrive();
  await typing;
  await expectLines(request, plan, [page], [letters]);
});

test('a new page: its title, Enter and the text without a pause', async ({ page, request }) => {
  const ann = await newUser(request, 'Ann Owner');
  await openAs(page, ann, await newSafePage(request, ann, null));
  await expectEditable(page);
  let arrive = () => {};
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(TICKET, async (route) => {
    await held;
    await route.fallback();
  });
  await page.getByRole('button', { name: 'Compose' }).click();
  await expect(title(page)).toHaveValue('');
  await expect(title(page)).toBeFocused();
  await page.keyboard.type('Shopping', { delay: 30 });
  await page.keyboard.press('Enter');
  await page.keyboard.type('- mi', { delay: 30 });
  await expectFrozen(page);
  arrive();
  await page.keyboard.type('lk\neggs', { delay: 30 });
  await expect(bodyOf(page).locator('ul > li')).toHaveText(['milk', 'eggs']);
  await expect(title(page)).toHaveValue('Shopping');
  const id = page.url().split('/page/')[1].slice(0, 36);
  const stored = async () => ((await (await request.get(`/api/pages/${id}`, { headers: authz(ann) })).json()) as { title: string }).title;
  await expect.poll(stored).toBe('Shopping');
});

for (const stage of ['ticket', 'document'] as const) {
  test(`going live again, the ${stage} is on its way: the letters go on where the caret was`, async ({ page, request }) => {
    const { plan, net } = await onRest(page, request);
    await page.keyboard.type('!');
    await expect(saveStatus(page)).toHaveText('Saved');
    // The first ticket and session belong to the attempt that finds out that live editing is back, the second to the page.
    let tickets = 0;
    let letGo = () => {};
    const held = new Promise<void>((resolve) => (letGo = resolve));
    await page.route(TICKET, async (route) => {
      tickets += 1;
      if (stage === 'ticket' && tickets === 2) await held;
      await route.fallback();
    });
    const before = net.opened;
    net.restore();
    if (stage === 'ticket') await expect.poll(() => tickets, { timeout: 20_000 }).toBe(2);
    else {
      await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 1);
      net.slow = [];
      await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 2);
    }
    await expectFrozen(page);
    await page.keyboard.type('abc', { delay: 30 });
    letGo();
    for (const send of net.slow?.splice(0) ?? []) send();
    net.slow = null;
    await untilOver(page, 'live');
    await page.keyboard.type('def', { delay: 30 });
    await expectLines(request, plan, [page], ['First line', 'Last line!abcdef']);
  });
}

test('going live again, and somebody else has written above and below: the letters are in the line they were typed in', async ({ page, request, browser }) => {
  const { plan, net } = await live(page, request, ['One', 'Two', 'Three'].map(line), 'Two');
  await net.drop('no live editing');
  await untilOver(page, 'REST');
  const bob = await memberOf(request, plan, 'editor', 'Bob Editor');
  const other = await browser.newPage();
  await openAs(other, bob, plan);
  await untilOver(other, 'live');
  await putCaret(other, 'One', 'end');
  await other.keyboard.type(' above');
  await putCaret(other, 'Three', 'end');
  await other.keyboard.type(' below');
  await expect.poll(() => storedLines(request, plan), { timeout: 10_000 }).toEqual(['One above', 'Two', 'Three below']);
  const before = net.opened;
  net.restore();
  await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 1);
  net.slow = [];
  await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 2);
  await expectFrozen(page);
  await page.keyboard.type(' abc');
  for (const send of net.slow.splice(0)) send();
  net.slow = null;
  await untilOver(page, 'live');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page, other], ['One above', 'Two abc!', 'Three below']);
  await other.close();
});

test('live, over REST after 5 s, and live again, typed all the time: every letter once and in order', async ({ page, request }) => {
  const { plan, net } = await live(page, request);
  let typed = '';
  let on = true;
  const typing = (async () => {
    for (let i = 0; on; i += 1) {
      const word = `w${i}`;
      await page.keyboard.type(word, { delay: 20 });
      typed += word;
    }
  })();
  await net.drop('no live editing');
  await untilOver(page, 'REST');
  net.restore();
  await untilOver(page, 'live');
  await page.waitForTimeout(500);
  on = false;
  await typing;
  await expectLines(request, plan, [page], ['First line', `Last line${typed}`]);
});

test('others wrote above and below meanwhile: the letters are where the caret was, and reach them', async ({ page, request, browser }) => {
  const { plan, net } = await live(page, request, ['One', 'Two', 'Three'].map(line), 'Two');
  const caret = () => bodyOf(page).evaluate((el) => (el as unknown as { editor: { state: { selection: { $head: { parentOffset: number } } } } }).editor.state.selection.$head.parentOffset);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(caret, 'the browser tells the editor a moment later').toBe(2);
  await net.drop('no live editing');
  await expectFrozen(page);
  const bob = await memberOf(request, plan, 'editor', 'Bob Editor');
  const other = await browser.newPage();
  await openAs(other, bob, plan);
  await expectEditable(other);
  await putCaret(other, 'One', 'end');
  await other.keyboard.type(' above');
  await putCaret(other, 'Three', 'end');
  await other.keyboard.type(' below');
  await putCaret(other, 'Two', 'start');
  await other.keyboard.type('before ');
  await other.keyboard.press('End');
  await other.keyboard.type(' behind');
  await page.keyboard.type('abc');
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.press('End'); // a caret in the middle of a line splits it on the screens of the others
  await expectLines(request, plan, [page, other], ['One above', 'before Twabco behind', 'Three below']);
  await other.close();
});

type DocNode = Awaited<ReturnType<typeof storedDoc>>;
const block = (type: string, ...content: DocNode[]): DocNode => ({ type, content });
const points = (...texts: string[]) => block('bulletList', ...texts.map((text) => block('listItem', line(text))));
const todos = (...texts: string[]) => block('taskList', ...texts.map((text) => ({ ...line(text), type: 'taskItem', attrs: { checked: false } })));
const table = (...rows: string[][]) => block('table', ...rows.map((row) => block('tableRow', ...row.map((text) => block('tableCell', line(text))))));

/** Every line of a page, the empty ones too, with what it is or is in: "taskItem: tea", "tableCell: 5", "paragraph: End". */
function linesOf(node: DocNode, inside = 'doc'): string[] {
  if (!['paragraph', 'heading', 'taskItem', 'toggleSummary', 'callout', 'codeBlock'].includes(node.type)) return (node.content ?? []).flatMap((child) => linesOf(child, node.type));
  return [`${inside === 'listItem' || inside === 'tableCell' ? inside : node.type}: ${(node.content ?? []).map(({ type, text }) => text ?? `<${type}>`).join('')}`];
}
/** Empty for the moment in which another editor takes the place of the one on the screen. */
const blocksOn = async (screen: Page) => linesOf((await bodyOf(screen).evaluate((el) => (el as unknown as { editor?: { getJSON(): DocNode } }).editor?.getJSON())) ?? block('doc'));
async function expectBlocks(request: Request, plan: SafePage, screens: Page[], lines: string[]): Promise<void> {
  for (const [i, screen] of screens.entries()) {
    await expect.poll(() => blocksOn(screen), i ? "on the other person's screen" : 'on the screen').toEqual(lines);
  }
  await expect.poll(async () => linesOf(await storedDoc(request, plan)), { message: 'in the database', timeout: 10_000 }).toEqual(lines);
}

/** Bob has the page open too, and is live all the time. */
async function withBob(browser: Browser, request: Request, plan: SafePage): Promise<Page> {
  const other = await browser.newPage();
  await openAs(other, await memberOf(request, plan, 'editor', 'Bob Editor'), plan);
  await untilOver(other, 'live');
  return other;
}
/**
 * What Bob has done is at the server now. His browser collects his edits for a moment before it sends them. If Ann's page
 * went live again before they are there, her line would still be in it, and she would type into it; and when his edit then
 * takes the line out, live editing takes out everything in it, also what she has just typed. That is so in every live page,
 * and it is not what these tests are about: here the line is gone before she is live again.
 */
async function isAtServer(request: Request, plan: SafePage, other: Page): Promise<void> {
  await expect.poll(async () => linesOf(await storedDoc(request, plan)), 'stored').toEqual(await blocksOn(other));
}
async function writesBehind(other: Page, ...lines: string[]): Promise<void> {
  for (const text of lines) {
    await putCaret(other, text, 'end');
    await other.keyboard.type(' b');
  }
}

interface Meanwhile {
  content: DocNode[];
  /** Ann's caret is at the end of this line. */
  at: string;
  bob: (other: Page) => Promise<void>;
  /** ... where she typed " mine" while her page was frozen, and " later" when it was not any more. */
  lines: string[];
}
const FIVE = ['One', 'Two', 'Three', 'Four', 'Five'];
const paragraphs = (...now: string[]) => now.map((text) => (text.startsWith('heading') ? text : `paragraph: ${text}`));
const meanwhile: Record<string, Meanwhile> = {
  'two to-dos of the same list are ticked': {
    content: [line('Shopping'), todos('milk', 'eggs', 'bread', 'butter', 'tea'), line('Bring bags')], at: 'bread',
    bob: async (other) => {
      for (const box of ['milk', 'tea']) await bodyOf(other).getByRole('checkbox', { name: box }).click();
    },
    lines: ['paragraph: Shopping', 'taskItem: milk', 'taskItem: eggs', 'taskItem: bread mine later', 'taskItem: butter', 'taskItem: tea', 'paragraph: Bring bags'],
  },
  'the first and the last point of the same list are changed': {
    content: [line('Shopping'), points('milk', 'eggs', 'bread', 'butter', 'tea'), line('Bring bags')], at: 'bread',
    bob: (other) => writesBehind(other, 'milk', 'tea'),
    lines: ['paragraph: Shopping', 'listItem: milk b', 'listItem: eggs', 'listItem: bread mine later', 'listItem: butter', 'listItem: tea b', 'paragraph: Bring bags'],
  },
  'two cells of the same table are changed': {
    content: [line('Top'), table(['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9']), line('End')], at: '5',
    bob: (other) => writesBehind(other, '1', '9'),
    lines: ['paragraph: Top', 'tableCell: 1 b', 'tableCell: 2', 'tableCell: 3', 'tableCell: 4', 'tableCell: 5 mine later', 'tableCell: 6', 'tableCell: 7', 'tableCell: 8', 'tableCell: 9 b', 'paragraph: End'],
  },
  'her line is changed too': {
    content: FIVE.map(line), at: 'Three',
    bob: async (other) => {
      await writesBehind(other, 'One', 'Five');
      await putCaret(other, 'Three', 'start');
      await other.keyboard.type('b ');
    },
    lines: paragraphs('One b', 'Two', 'b Three mine later', 'Four', 'Five b'),
  },
  'her line is a heading now': {
    content: FIVE.map(line), at: 'Three',
    bob: async (other) => {
      await writesBehind(other, 'One', 'Five');
      await putCaret(other, 'Three', 'start');
      await other.keyboard.type('# ');
    },
    lines: paragraphs('One b', 'Two', 'heading: Three mine later', 'Four', 'Five b'),
  },
  'her line is taken out: it gets a new one there': {
    content: FIVE.map(line), at: 'Three',
    bob: async (other) => {
      await writesBehind(other, 'One', 'Five');
      await removeLines(other, 'Three');
    },
    lines: paragraphs('One b', 'Two', ' mine later', 'Four', 'Five b'),
  },
  'her line is taken out, and the ones around it read almost the same': {
    content: ['Step 1', 'Step 2', 'Step 3', 'Step 4'].map(line), at: 'Step 3',
    bob: (other) => removeLines(other, 'Step 3'),
    lines: paragraphs('Step 1', 'Step 2', ' mine later', 'Step 4'),
  },
  'her to-do is taken out: it gets a new one there': {
    content: [line('Shopping'), todos('milk', 'bread', 'tea'), line('Bring bags')], at: 'bread',
    bob: async (other) => {
      await writesBehind(other, 'milk', 'tea');
      await removeLines(other, 'bread');
    },
    lines: ['paragraph: Shopping', 'taskItem: milk b', 'taskItem:  mine later', 'taskItem: tea b', 'paragraph: Bring bags'],
  },
};
for (const [what, { content, at, bob, lines }] of Object.entries(meanwhile)) {
  for (const how of ['live', 'over REST', 'live after REST'] as const) {
    test(`somebody else at work, ${what}: what was typed is in no line of theirs, ${how}`, async ({ page, request, browser }) => {
      test.setTimeout(60_000);
      const { plan, net } = await live(page, request, content, at);
      const other = await withBob(browser, request, plan);
      await net.drop('no live editing');
      await expectFrozen(page);
      if (how === 'live after REST') {
        await untilOver(page, 'REST');
        await bob(other);
        await isAtServer(request, plan, other);
        const before = net.opened;
        net.restore();
        await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 1);
        net.slow = [];
        await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 2);
        await expectFrozen(page);
      } else {
        await bob(other);
        await isAtServer(request, plan, other);
      }
      await page.keyboard.type(' mine');
      if (how === 'live') net.restore();
      for (const send of net.slow?.splice(0) ?? []) send();
      net.slow = null;
      await untilOver(page, how === 'over REST' ? 'REST' : 'live');
      await page.keyboard.type(' later');
      if (how === 'over REST') await untilSavedBesideOthers(page);
      await expectBlocks(request, plan, [page, other], lines);
      for (const screen of [page, other]) await expect(screen.getByRole('button', { name: 'Keep mine' })).toHaveCount(0);
      await other.close();
    });
  }
}

for (const how of ['live', 'over REST'] as const) {
  test(`somebody else at work, and she writes in one of several empty lines: the letters are in that one, ${how}`, async ({ page, request, browser }) => {
    const { plan, net } = await live(page, request, ['One', '', 'Three', '', 'Five'].map(line), 'Three');
    await page.keyboard.press('ArrowDown');
    const other = await withBob(browser, request, plan);
    await net.drop('no live editing');
    await expectFrozen(page);
    await writesBehind(other, 'One', 'Five');
    await page.keyboard.type('mine');
    if (how === 'live') net.restore();
    await untilOver(page, how === 'live' ? 'live' : 'REST');
    await page.keyboard.type(' later');
    if (how === 'over REST') await untilSavedBesideOthers(page);
    await expectBlocks(request, plan, [page, other], paragraphs('One b', '', 'Three', 'mine later', 'Five b'));
    await other.close();
  });
}

/**
 * React draws a to-do, a toggle, a callout and a block of code a moment after a new editor has the text. From `hold` on it
 * draws nothing in the text of a page, until `draw`. Installed before the page is opened.
 */
async function drawing(page: Page) {
  await page.addInitScript(() => {
    const waiting = new Map<Node, Node>();
    let isHeld = false;
    const { appendChild, removeChild } = Node.prototype;
    Node.prototype.appendChild = function <T extends Node>(this: Node, child: T): T {
      if (!isHeld || !(this instanceof HTMLElement) || !this.classList.contains('react-renderer')) return appendChild.call(this, child) as T;
      waiting.set(child, this);
      return child;
    };
    // The editor can go before it was drawn.
    Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
      return waiting.delete(child) ? child : (removeChild.call(this, child) as T);
    };
    const hold = () => (isHeld = true);
    const draw = () => {
      isHeld = false;
      for (const [child, parent] of waiting) appendChild.call(parent, child);
      waiting.clear();
    };
    Object.assign(window, { hold, draw });
  });
  type Drawing = { hold(): void; draw(): void };
  return {
    hold: () => page.evaluate(() => (window as unknown as Drawing).hold()),
    draw: () => page.evaluate(() => (window as unknown as Drawing).draw()),
  };
}
/** The page has arrived, and its text begins with `first`, which is not drawn yet. Ann has clicked into it. */
async function undrawn(page: Page, request: Request, first: DocNode) {
  const { hold, draw } = await drawing(page);
  const opened = await opening(page, request, [first, line('Four')]);
  await hold();
  await bodyOf(page).click();
  return { ...opened, draw };
}

const drawnByReact: Record<string, [DocNode, string[]]> = {
  'a to-do': [todos('Three'), ['taskItem: abcdefThree']],
  'a toggle': [{ ...block('toggle', { ...line('Three'), type: 'toggleSummary' }, block('toggleContent', line('inside'))), attrs: { open: true } }, ['toggleSummary: abcdefThree', 'paragraph: inside']],
  'a callout': [{ ...block('callout', line('Three')), attrs: { icon: '💡', color: null } }, ['callout: abcdefThree']],
  'a block of code': [{ ...line('Three'), type: 'codeBlock' }, ['codeBlock: abcdefThree']],
};
for (const [what, [first, lines]] of Object.entries(drawnByReact)) {
  test(`typed while ${what} is not drawn yet: the letters are in it, and in no other line`, async ({ page, request }) => {
    const { plan, arrive, draw } = await undrawn(page, request, first);
    await page.keyboard.type('ab');
    await arrive();
    await page.keyboard.type('cd');
    await draw();
    await page.keyboard.type('ef');
    await caretInBody(page);
    await expectBlocks(request, plan, [page], [...lines, 'paragraph: Four']);
  });
}

test('typed while a to-do is not drawn yet: Backspace, Enter, arrows, undo and composed characters keep their order', async ({ page, request }) => {
  const { plan, arrive, draw } = await undrawn(page, request, todos('Three'));
  const ime = await composer(page);
  await arrive();
  await page.keyboard.type('mime');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('ne');
  await page.keyboard.press('Enter');
  await page.keyboard.type('b');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('z');
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.type('a');
  await ime.compose('´');
  await draw();
  expect(await blocksOn(page), 'not in the middle of it').toEqual(['taskItem: Three', 'paragraph: Four']);
  await ime.commit('é');
  await page.keyboard.type('!');
  await expectBlocks(request, plan, [page], ['taskItem: mine', 'taskItem: aé!bThree', 'paragraph: Four']);
});

test('typed while a to-do is not drawn yet, and then the person clicks into another line: each letter is where it was meant', async ({ page, request }) => {
  const { plan, arrive, draw } = await undrawn(page, request, todos('Three'));
  await arrive();
  await page.keyboard.type('abcd');
  await bodyOf(page).getByText('Four').click();
  await page.keyboard.press('End');
  await page.keyboard.type('ef');
  await draw();
  await page.keyboard.type('g');
  await expectBlocks(request, plan, [page], ['taskItem: abcdThree', 'paragraph: Fourefg']);
});

test('typed while a to-do is not drawn yet, and it never is: the letters are in it after 3 s, and the next ones in no other line', async ({ page, request }) => {
  const { plan, arrive, draw } = await undrawn(page, request, todos('Three'));
  await arrive();
  await page.keyboard.type('abc');
  await expectBlocks(request, plan, [page], ['taskItem: abcThree', 'paragraph: Four']);
  await page.keyboard.type('x');
  await draw();
  await bodyOf(page).getByText('Four').click();
  await page.keyboard.press('End');
  await page.keyboard.type('d');
  await expectBlocks(request, plan, [page], ['taskItem: abcThree', 'paragraph: Fourd']);
});

/** ... or the page was live, and is live again after REST, with the caret in "bread". */
async function undrawnAgain(page: Page, request: Request, meanwhile?: (plan: SafePage) => Promise<void>) {
  const { hold, draw } = await drawing(page);
  const { plan, net } = await dropped(page, request, [line('Shopping'), todos('milk', 'bread', 'tea'), line('Bring bags')], 'bread');
  await meanwhile?.(plan);
  await untilOver(page, 'REST');
  await hold();
  const before = net.opened;
  net.restore();
  await expect.poll(() => net.opened, { timeout: 20_000 }).toBe(before + 2);
  await untilOver(page, 'live');
  return { plan, net, draw };
}

test('the connection is lost while a to-do is not drawn yet: nothing goes into the text before it is back', async ({ page, request }) => {
  const { plan, arrive, draw, net } = await undrawn(page, request, todos('Three'));
  await arrive();
  await page.keyboard.type('ab');
  await net.drop('no live editing');
  await expectFrozen(page);
  await draw();
  await page.waitForTimeout(3_500);
  expect(await blocksOn(page)).toEqual(['taskItem: Three', 'paragraph: Four']);
  await page.keyboard.type('c');
  net.restore();
  await untilOver(page, 'live');
  await expectBlocks(request, plan, [page], ['taskItem: abcThree', 'paragraph: Four']);
});

/** As `opening`; but the live session does not pass through the test: what a tab sends while it is closed would not. */
async function openingForReal(page: Page, request: Request, content: DocNode[]) {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, content);
  let arrive = () => {};
  const mayArrive = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(TICKET, async (route) => {
    await mayArrive;
    await route.fallback();
  });
  await openAs(page, ann, plan);
  await expectFrozen(page);
  return {
    plan,
    arrive: async () => {
      arrive();
      await untilOver(page, 'live');
    },
  };
}
/** The page has arrived, and its text begins with `first`, which is not drawn yet. */
async function undrawnForReal(page: Page, request: Request, first: DocNode) {
  const { hold, draw } = await drawing(page);
  const { plan, arrive } = await openingForReal(page, request, [first, line('Four')]);
  await hold();
  await bodyOf(page).click();
  await arrive();
  return { plan, draw };
}

for (const how of ['goes to another page', 'closes the tab'] as const) {
  test(`typed while a to-do is not drawn yet, and the person ${how}: the letters are stored`, async ({ page, request }) => {
    const { plan } = await undrawnForReal(page, request, todos('Three'));
    await page.keyboard.type('abc');
    await (await composer(page)).compose('´');
    expect(await blocksOn(page), 'still collected').toEqual(['taskItem: Three', 'paragraph: Four']);
    if (how === 'closes the tab') await page.close({ runBeforeUnload: true });
    else await clickInSidebar(page, 'Getting started');
    await expect.poll(async () => linesOf(await storedDoc(request, plan))).toEqual(['taskItem: abc´Three', 'paragraph: Four']);
  });

  test(`the page arrives while a character is being composed, and the person ${how}: what was typed is stored`, async ({ page, request }) => {
    const { plan, arrive } = await openingForReal(page, request, TEXT.map(line));
    await bodyOf(page).click();
    await page.keyboard.type('ab');
    await (await composer(page)).compose('´');
    await arrive();
    expect(await shownLines(page), 'still being composed').toEqual(TEXT);
    if (how === 'closes the tab') await page.close({ runBeforeUnload: true });
    else await clickInSidebar(page, 'Getting started');
    await expectLines(request, plan, [], ['ab´First line', 'Last line']);
  });

  test(`the page arrives while a character is being composed in a new block of code, and the person ${how}: all of it is stored, in order`, async ({ page, request }) => {
    const { plan, arrive } = await openingForReal(page, request, TEXT.map(line));
    await bodyOf(page).click();
    await page.keyboard.type('before\n``` if (x) {\n  y');
    await (await composer(page)).compose('´');
    await arrive();
    expect(await shownLines(page), 'still being composed').toEqual(TEXT);
    if (how === 'closes the tab') await page.close({ runBeforeUnload: true });
    else await clickInSidebar(page, 'Getting started');
    await expect.poll(async () => linesOf(await storedDoc(request, plan)), { timeout: 10_000 }).toEqual(['paragraph: before', 'codeBlock: if (x) {\n  y´First line', 'paragraph: Last line']);
  });
}

test('typed while a to-do is not drawn yet, and somebody else takes it out: the letters get a new one there', async ({ page, request, browser }) => {
  test.setTimeout(60_000);
  let other!: Page;
  const { plan, draw } = await undrawnAgain(page, request, async (it) => {
    other = await withBob(browser, request, it);
  });
  await page.keyboard.type(' mine');
  await removeLines(other, 'bread');
  await expect.poll(() => blocksOn(page)).not.toContain('taskItem: bread');
  await draw();
  await page.keyboard.type(' later');
  await expectBlocks(request, plan, [page, other], ['paragraph: Shopping', 'taskItem: milk', 'taskItem:  mine later', 'taskItem: tea', 'paragraph: Bring bags']);
  await other.close();
});

// All of these are drawn by React: what a typing rule makes (it fires with the first or the last letters here), and a new line
// of its kind. React must have nothing left to do from the new editor by then. Otherwise the block handle gives the editor
// its plugin in the middle of that change, the live document takes the change back, and the next letters go in front of it.
/** The rule for a formula leaves its two "$" standing, on every page. That is not what this is about. */
const formula = (before: string, after: string) => expect.stringMatching(new RegExp(`^paragraph: ${before}\\$?<mathInline>\\$?${after}$`)) as unknown as string;
for (const [what, first, keys, made] of [
  ['a block of code, first', line('One'), '\n``` if (x) {\n  y\n}', ['paragraph: One', 'codeBlock: if (x) {\n  y\n} later']],
  ['a block of code, last', line('One'), '\nbefore\n``` ', ['paragraph: One', 'paragraph: before', 'codeBlock:  later']],
  ['a formula, first', line('One'), '\n$x$ after', ['paragraph: One', formula('', ' after later')]],
  ['a formula, last', line('One'), '\nbefore $x$', ['paragraph: One', formula('before ', ' later')]],
  ['a to-do, first', todos('One'), '\ntwo', ['taskItem: One', 'taskItem: two later']],
  ['a to-do, last', todos('One'), ' more\n', ['taskItem: One more', 'taskItem:  later']],
] as Array<[string, DocNode, string, string[]]>) {
  test(`what is typed while the page goes live again makes ${what}: all of it is there, in order`, async ({ page, request }) => {
    const { plan, net } = await live(page, request, [first, line('Two')], 'One');
    await net.drop('no live editing');
    await expectFrozen(page);
    // Whether the editor has all its plugins when it takes the first letter, and how often one is added after that.
    await page.evaluate(() => {
      const seen = { first: null as boolean | null, later: 0 };
      (window as unknown as { seen: typeof seen }).seen = seen;
      let last: Element | null = null;
      new MutationObserver(() => {
        interface Change { docChanged: boolean; meta: object }
        interface Shown extends Element { editor: { state: { plugins: Array<{ key: string }> }; on(event: string, then: (change: { transaction: Change }) => void): void } }
        const body = document.querySelector<Shown>('.editor-body .ProseMirror');
        if (!body || body === last) return;
        last = body;
        const { editor } = body;
        const there = () => editor.state.plugins.some(({ key }) => key.startsWith('dragHandle'));
        let had = there();
        editor.on('transaction', ({ transaction }) => {
          if (had !== there() && seen.first !== null) seen.later += 1;
          had = there();
          if (seen.first === null && transaction.docChanged && !Object.keys(transaction.meta).some((key) => key.startsWith('y-sync'))) seen.first = had;
        });
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.keyboard.type(keys);
    net.restore();
    await untilOver(page, 'live');
    await caretInBody(page);
    await page.keyboard.type(' later');
    await expectBlocks(request, plan, [page], [...made, 'paragraph: Two']);
    expect(await page.evaluate(() => (window as unknown as { seen: object }).seen)).toEqual({ first: true, later: 0 });
  });
}

test('one undo takes back the letters together with the line that was made for them', async ({ page, request, browser }) => {
  const { plan, net } = await live(page, request, FIVE.map(line), 'Three');
  const other = await withBob(browser, request, plan);
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('mine');
  await removeLines(other, 'Three');
  await isAtServer(request, plan, other);
  net.restore();
  await untilOver(page, 'live');
  await expectBlocks(request, plan, [page, other], paragraphs('One', 'Two', 'mine', 'Four', 'Five'));
  await page.keyboard.press('ControlOrMeta+z');
  await expectBlocks(request, plan, [page, other], paragraphs('One', 'Two', 'Four', 'Five'));
  await other.close();
});

test('her line is taken out, and she has typed nothing: no line is made, and the caret is next to where it was', async ({ page, request, browser }) => {
  const { plan, net } = await live(page, request, FIVE.map(line), 'Three');
  const other = await withBob(browser, request, plan);
  await net.drop('no live editing');
  await expectFrozen(page);
  await removeLines(other, 'Three');
  await isAtServer(request, plan, other);
  net.restore();
  await untilOver(page, 'live');
  await caretInBody(page);
  await expectBlocks(request, plan, [page, other], paragraphs('One', 'Two', 'Four', 'Five'));
  await page.keyboard.type('later ');
  await expectBlocks(request, plan, [page, other], paragraphs('One', 'Two', 'later Four', 'Five'));
  await other.close();
});

test('the page is saved over REST without the line somebody types in: the letters get a line in the same place', async ({ page, request }) => {
  const { plan, net } = await dropped(page, request, FIVE.map(line), 'Three');
  await page.keyboard.type(' mine');
  await saveOverRest(request, plan, ['One b', 'Two', 'Four', 'Five b'].map(line));
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.type(' later');
  await expectBlocks(request, plan, [page], paragraphs('One b', 'Two', ' mine later', 'Four', 'Five b'));
});

for (const choice of ['Keep mine', 'Load their version'] as const) {
  test(`typed without a pause right after "${choice}", until the page is live again: every letter once and in order`, async ({ page, request, browser }) => {
    const { plan } = await live(page, request);
    const other = await withBob(browser, request, plan);
    await page.keyboard.type(' mine');
    await expect.poll(() => shownLines(other)).toEqual(['First line', 'Last line mine']);
    await saveOverRest(request, plan, [...TEXT, 'saved over REST'].map(line));
    await expect(page.getByRole('button', { name: choice })).toBeVisible();
    await page.getByRole('button', { name: choice }).click();
    const chosen = choice === 'Keep mine' ? ['First line', 'Last line mine', 'saved over REST'] : [...TEXT, 'saved over REST'];
    await expect.poll(() => shownLines(page), { intervals: [5] }).toEqual(chosen);
    const last = bodyOf(page).locator('p').last();
    await last.click({ position: { x: (await last.boundingBox())!.width - 4, y: 8 } });
    let isLive = false;
    const goesLive = untilOver(page, 'live').finally(() => (isLive = true));
    let typed = '';
    for (let i = 0; !isLive || i < 10; i += 1) {
      const word = ` w${i}`; // never bare numbers, see live-rest.spec.ts
      await page.keyboard.type(word);
      typed += word;
    }
    await goesLive;
    await page.keyboard.type(' end');
    await expectLines(request, plan, [page, other], [...chosen.slice(0, -1), `${chosen.at(-1)}${typed} end`]);
    await expect(page.getByRole('button', { name: choice })).toHaveCount(0);
    await other.close();
  });
}

/** Selects this text in the line that says `text`. */
async function selectWords(page: Page, text: string, words: string): Promise<void> {
  await bodyOf(page).evaluate((el, [whole, part]) => {
    const { editor } = el as unknown as { editor: { state: { doc: { descendants(visit: (node: { isTextblock: boolean; textContent: string }, at: number) => void): void } }; commands: { setTextSelection(range: { from: number; to: number }): void }; view: { focus(): void } } };
    let from = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === whole) from = pos + 1 + whole.indexOf(part);
    });
    editor.commands.setTextSelection({ from, to: from + part.length });
    editor.view.focus();
  }, [text, words] as const);
  await expect.poll(() => selected(page)).toBe(words);
}
const selected = (page: Page) => page.evaluate(() => window.getSelection()!.toString());
const GREEK = ['One', 'alpha beta gamma delta', 'Last'];

for (const how of ['live', 'over REST'] as const) {
  test(`typed over selected words, and somebody else has written between them: their words stay, ${how}`, async ({ page, request, browser }) => {
    const { plan, net } = await live(page, request, GREEK.map(line));
    const other = await withBob(browser, request, plan);
    await selectWords(page, 'alpha beta gamma delta', 'beta gamma');
    await net.drop('no live editing');
    await expectFrozen(page);
    await page.keyboard.type('mine');
    await selectWords(other, 'alpha beta gamma delta', ' gamma');
    await other.keyboard.press('ArrowLeft');
    await other.keyboard.type(' BOB');
    if (how === 'live') net.restore();
    await untilOver(page, how === 'live' ? 'live' : 'REST');
    await page.keyboard.type('!');
    if (how === 'over REST') await untilSavedBesideOthers(page);
    await expectBlocks(request, plan, [page, other], paragraphs('One', 'alpha beta BOB gammamine! delta', 'Last'));
    await other.close();
  });

  test(`everything is selected and typed over, and somebody else has written on the page: nothing of theirs goes, ${how}`, async ({ page, request, browser }) => {
    const { plan, net } = await live(page, request, GREEK.map(line));
    const other = await withBob(browser, request, plan);
    await page.keyboard.press('ControlOrMeta+a');
    await net.drop('no live editing');
    await expectFrozen(page);
    await page.keyboard.type('x');
    await putCaret(other, 'Last', 'end');
    await other.keyboard.press('Enter');
    await other.keyboard.type('BOB');
    if (how === 'live') net.restore();
    await untilOver(page, how === 'live' ? 'live' : 'REST');
    if (how === 'over REST') await untilSavedBesideOthers(page);
    await expectLines(request, plan, [page, other], ['One', 'alpha beta gamma delta', 'Lastx', 'BOB']);
    await other.close();
  });
}

test('typed over selected words, and nobody has changed them: the letters take their place, as always', async ({ page, request, browser }) => {
  const { plan, net } = await live(page, request, GREEK.map(line));
  const other = await withBob(browser, request, plan);
  await selectWords(page, 'alpha beta gamma delta', 'beta gamma');
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Shift');
  expect(await selected(page), 'keys that write nothing leave the selection').toBe('beta gamma');
  await page.keyboard.type('mine');
  await writesBehind(other, 'One');
  await putCaret(other, 'alpha beta gamma delta', 'start');
  await other.keyboard.type('b ');
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.type('!');
  await expectBlocks(request, plan, [page, other], paragraphs('One b', 'b alpha mine! delta', 'Last'));
  await other.close();
});

test('words are selected, and the person presses Enter: a new line, as always', async ({ page, request }) => {
  const { plan, net } = await live(page, request, GREEK.map(line));
  await selectWords(page, 'alpha beta gamma delta', 'beta gamma ');
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.press('Enter');
  await page.keyboard.type('x');
  net.restore();
  await untilOver(page, 'live');
  await expectBlocks(request, plan, [page], paragraphs('One', 'alpha ', 'xdelta', 'Last'));
});

test('words are typed over, and then the person clicks into the words that were there: it goes on behind the new ones', async ({ page, request }) => {
  const { plan, net } = await live(page, request, ['One', 'alpha', 'Last'].map(line));
  await selectWords(page, 'alpha', 'alpha');
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('omega');
  await bodyOf(page).getByText('alpha').click({ position: { x: 14, y: 8 } });
  await page.keyboard.type('!');
  net.restore();
  await untilOver(page, 'live');
  await expectLines(request, plan, [page], ['One', 'omega!', 'Last']);
});

test('the person clicks into the same place once more: it goes on behind what was typed there, also in a new list', async ({ page, request }) => {
  const { plan, net } = await live(page, request, ['One', 'Next'].map(line), 'One');
  await page.keyboard.press('Enter');
  await expect(bodyOf(page).locator('p')).toHaveCount(3);
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('- a');
  await bodyOf(page).locator('p').nth(1).click();
  await page.keyboard.type('b');
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.type('c');
  await expectBlocks(request, plan, [page], ['paragraph: One', 'listItem: abc', 'paragraph: Next']);
});

test('all of the page is selected, dividers too, and nobody has changed it: the letters take its place, as always', async ({ page, request }) => {
  const { plan, net } = await live(page, request, [block('horizontalRule'), line('One'), block('horizontalRule')], 'One');
  await page.keyboard.press('ControlOrMeta+a');
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('x');
  net.restore();
  await untilOver(page, 'live');
  await expectLines(request, plan, [page], ['x']);
  await expect(bodyOf(page).locator('hr')).toHaveCount(0);
});

for (const [how, go] of [
  ['clicks beside the text', (page: Page) => saveStatus(page).click()],
  ['goes to a button with the keyboard', (page: Page) => page.getByRole('button', { name: 'Compose' }).focus()],
] as const) {
  test(`words are selected, and the person ${how}: what is typed then is not for the text`, async ({ page, request }) => {
    const { plan, net } = await live(page, request, GREEK.map(line));
    await selectWords(page, 'alpha beta gamma delta', 'beta');
    await net.drop('no live editing');
    await expectFrozen(page);
    await go(page);
    await page.keyboard.type('xyz');
    await expect(field(page)).toHaveCount(0);
    net.restore();
    await untilOver(page, 'live');
    await expect(bodyOf(page)).not.toBeFocused();
    await expectLines(request, plan, [page], GREEK);
  });
}

test('selected text of the frozen page is copied, stays selected, and gives way to what is pasted or typed', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const { plan, net } = await live(page, request, GREEK.map(line));
  await selectWords(page, 'alpha beta gamma delta', 'beta gamma');
  await net.drop('no live editing');
  await expectFrozen(page);
  expect(await selected(page)).toBe('beta gamma');
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(clipboard).toBe('beta gamma');
  expect(await selected(page)).toBe('beta gamma');
  net.restore();
  await untilOver(page, 'live');
  expect(await selected(page), 'and afterwards').toBe('beta gamma');
  await caretInBody(page);

  // Nothing is selected: Cmd+A takes all of the text, as in a page that can be typed in.
  await putCaret(page, 'Last', 'end');
  await net.drop('no live editing');
  await expectFrozen(page);
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(clipboard).toBe(GREEK.join('\n\n'));
  await page.keyboard.press('ControlOrMeta+v');
  await page.keyboard.type('!');
  net.restore();
  await untilOver(page, 'live');
  await expectLines(request, plan, [page], ['One', 'alpha beta gamma delta', 'Last!']);
});

test('Enter in the title of a frozen page that nobody has clicked into, and Cmd+A: all of the text is seen selected, and is copied', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, GREEK.map(line));
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await untilOver(page, 'live');
  await title(page).click();
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.press('Enter');
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  expect(await selected(page)).toBe(GREEK.join('\n\n'));
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(GREEK.join('\n\n'));
});

for (const [what, content, copied] of [
  ['a divider', [line('One'), block('horizontalRule'), line('Two')], '<hr'],
  ['cells of a table', [line('One'), table(['a', 'b'], ['c', 'd']), line('Two')], '<table'],
] as Array<[string, DocNode[], string]>) {
  test(`selected in the frozen page and copied: ${what}`, async ({ page, request, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const { net } = await live(page, request, content, 'One');
    await page.evaluate(() => navigator.clipboard.writeText('nothing'));
    const clipboard = () =>
      page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        return item.types.includes('text/html') ? (await item.getType('text/html')).text() : 'no html';
      });
    if (what === 'a divider') await bodyOf(page).locator('hr').click();
    else {
      await bodyOf(page).locator('td').first().hover();
      await page.mouse.down();
      await bodyOf(page).locator('td').nth(1).hover();
      await page.mouse.up();
      await expect(bodyOf(page).locator('.selectedCell')).toHaveCount(2);
    }
    await net.drop('no live editing');
    await expectFrozen(page);
    await expect(field(page)).toBeFocused();
    await page.keyboard.press('ControlOrMeta+c');
    await expect.poll(clipboard).toContain(copied);

    // With letters in the field, what the person has not selected there is not copied.
    await page.evaluate(() => navigator.clipboard.writeText('nothing'));
    await page.keyboard.type('x');
    await page.keyboard.press('ControlOrMeta+c');
    await page.waitForTimeout(100);
    expect(await clipboard()).toBe('no html');
  });
}

test('nothing is selected, and Cmd+C is pressed in the frozen page: the clipboard keeps what it has', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await dropped(page, request, GREEK.map(line), 'Last');
  await page.evaluate(() => navigator.clipboard.writeText('from before'));
  await page.keyboard.press('ControlOrMeta+c');
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('from before');
});

test('words are selected, and the connection is back a moment later in the same editor: they stay selected, and nothing is done to the text', async ({ page, request }) => {
  const { plan, net } = await live(page, request, GREEK.map(line));
  await selectWords(page, 'alpha beta gamma delta', 'beta');
  await bodyOf(page).evaluate((el) => {
    type Step = { transaction: { docChanged: boolean; selectionSet: boolean; getMeta(key: string): unknown } };
    const { editor } = el as unknown as { editor: { on(event: 'transaction', heard: (step: Step) => void): void } };
    const steps: string[] = [];
    Object.assign(window, { steps });
    el.id = 'the-same-editor';
    editor.on('transaction', ({ transaction }) => {
      // Live editing draws the text once more when it is back.
      if ((transaction.docChanged || transaction.selectionSet) && !transaction.getMeta('y-sync$')) steps.push(`text ${transaction.docChanged}`);
    });
  });
  await net.drop('no live editing');
  await expectFrozen(page);
  net.restore();
  await untilOver(page, 'live');
  await expect(page.locator('#the-same-editor')).toBeVisible();
  await caretInBody(page);
  expect(await selected(page)).toBe('beta');
  expect(await page.evaluate(() => (window as unknown as { steps: string[] }).steps)).toEqual([]);
  await page.keyboard.type('x');
  await expectLines(request, plan, [page], ['One', 'alpha x gamma delta', 'Last']);
});

test('words are selected with the mouse in the frozen text, and typed over', async ({ page, request }) => {
  const { plan, net } = await dropped(page, request, GREEK.map(line), 'Last');
  await page.keyboard.type(' first');
  await bodyOf(page).getByText('alpha beta').dblclick({ position: { x: 8, y: 8 } });
  await expect.poll(async () => (await selected(page)).trim()).toBe('alpha');
  await page.keyboard.type('omega');
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.type('!');
  // On some systems a double click selects the space behind the word too.
  await expect.poll(async () => (await shownLines(page))[1]).toMatch(/^omega! ?beta gamma delta$/);
  await expectLines(request, plan, [page], ['One', (await shownLines(page))[1], 'Last first']);
});

test('words are selected when the connection is lost, and REST takes over: they are selected again, and the next letter takes their place', async ({ page, request }) => {
  const { plan, net } = await live(page, request, GREEK.map(line));
  await selectWords(page, 'alpha beta gamma delta', 'beta');
  await net.drop('no live editing');
  await untilOver(page, 'REST');
  await caretInBody(page);
  expect(await selected(page), 'to be seen before anything is typed').toBe('beta');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['One', 'alpha ! gamma delta', 'Last']);
});

for (const [where, change, lines] of [
  ['in the same line', async (other: Page) => {
    await putCaret(other, 'alpha beta gamma delta', 'end');
    await other.keyboard.type(' BOB');
  }, ['One', 'alpha beta! gamma delta BOB', 'Last']],
  ['in another line', async (other: Page) => {
    await putCaret(other, 'One', 'start');
    await other.keyboard.type('BOB ');
  }, ['BOB One', 'alpha beta! gamma delta', 'Last']],
] as const) {
  test(`words are selected when the connection is lost, somebody else writes ${where}, and REST takes over: nothing is replaced, and the person goes on behind them`, async ({ page, request, browser }) => {
    const { plan, net } = await live(page, request, GREEK.map(line));
    const other = await withBob(browser, request, plan);
    await selectWords(page, 'alpha beta gamma delta', 'beta');
    await net.drop('no live editing');
    await expectFrozen(page);
    await change(other);
    await expect.poll(async () => (await storedLines(request, plan)).join()).toContain('BOB');
    await untilOver(page, 'REST');
    await caretInBody(page);
    expect(await selected(page)).toBe('');
    await page.keyboard.type('!');
    await untilSavedBesideOthers(page);
    await expectLines(request, plan, [page, other], [...lines]);
    await other.close();
  });
}

for (const how of ['live', 'over REST'] as const) {
  test(`words are selected, and the person clicks somewhere else in the frozen text: they are not selected again, ${how}`, async ({ page, request }) => {
    const { plan, net } = await live(page, request, GREEK.map(line));
    await selectWords(page, 'alpha beta gamma delta', 'beta');
    await net.drop('no live editing');
    await expectFrozen(page);
    const last = bodyOf(page).getByText('Last');
    await last.click({ position: { x: (await last.boundingBox())!.width - 5, y: 8 } });
    if (how === 'live') net.restore();
    await untilOver(page, how === 'live' ? 'live' : 'REST');
    await caretInBody(page);
    expect(await selected(page)).toBe('');
    await page.keyboard.type('!');
    await expectLines(request, plan, [page], ['One', 'alpha beta gamma delta', 'Last!']);
  });
}

for (const [where, letters, wanted] of [
  ['in front of the word', '', 'xomega! beta gamma delta'],
  ['in the word', 'alp', 'alpxhaomega! beta gamma delta'],
  ['right behind the word', 'alpha', 'omega!x beta gamma delta'],
]) {
  test(`letters are typed ${where}, then the word is selected with the mouse and typed over: none of them is lost`, async ({ page, request }) => {
    const { plan, net } = await live(page, request, GREEK.map(line));
    await selectWords(page, 'alpha beta gamma delta', letters);
    if (letters) await page.keyboard.press('ArrowRight');
    await net.drop('no live editing');
    await expectFrozen(page);
    await page.keyboard.type('x');
    await bodyOf(page).getByText('alpha beta').dblclick({ position: { x: 8, y: 8 } });
    await page.keyboard.type('omega');
    net.restore();
    await untilOver(page, 'live');
    await page.keyboard.type('!');
    await expectLines(request, plan, [page], ['One', wanted, 'Last']);
  });
}

test('the page freezes right after an arrow key, before the editor knows of it: the selected word is not typed over', async ({ page, request }) => {
  // A browser tells of a new place of the caret some milliseconds after the key. Here it does not tell of it at all.
  await page.addInitScript(() => {
    window.addEventListener('selectionchange', (e) => {
      if ((window as unknown as { silent?: boolean }).silent) e.stopImmediatePropagation();
    }, true);
  });
  const { plan, net } = await live(page, request, GREEK.map(line));
  await selectWords(page, 'alpha beta gamma delta', 'beta');
  await page.evaluate(() => Object.assign(window, { silent: true }));
  await page.keyboard.press('ArrowRight');
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.evaluate(() => Object.assign(window, { silent: false }));
  await page.keyboard.type('x');
  net.restore();
  await untilOver(page, 'live');
  await caretInBody(page);
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['One', 'alpha betax! gamma delta', 'Last']);
});

test('letters are typed in the line above, then a word is selected with the mouse and typed over', async ({ page, request }) => {
  const { plan, net } = await dropped(page, request, GREEK.map(line), 'One');
  await page.keyboard.type(' first');
  await bodyOf(page).getByText('alpha beta').dblclick({ position: { x: 8, y: 8 } });
  await page.keyboard.type('omega');
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['One first', 'omega! beta gamma delta', 'Last']);
});

const elsewhere = {
  'the title': { go: (page: Page) => title(page).click(), there: title },
  'the search': { go: (page: Page) => page.keyboard.press('ControlOrMeta+k'), there: (page: Page) => page.getByRole('dialog').getByRole('textbox').or(page.getByPlaceholder(/search/i)).first() },
  'a comment': {
    go: async (page: Page) => {
      await page.getByRole('button', { name: 'Comments' }).first().click();
      await page.getByPlaceholder(/^Add a comment/).click();
    },
    there: (page: Page) => page.getByPlaceholder(/^Add a comment/),
  },
};
for (const [where, { go, there }] of Object.entries(elsewhere)) {
  test(`the person goes to ${where} meanwhile: the focus stays there, and what was typed before is in the body`, async ({ page, request }) => {
    const { plan, arrive } = await opening(page, request);
    await bodyOf(page).click();
    await page.keyboard.type('abc');
    await go(page);
    await expect(there(page)).toBeFocused();
    const was = await there(page).inputValue();
    await page.keyboard.press('End');
    await page.keyboard.type('xyz');
    await arrive();
    await page.keyboard.type('123');
    await expect(there(page)).toBeFocused();
    await expect(there(page)).toHaveValue(`${was}xyz123`);
    await expectLines(request, plan, [page], ['abcFirst line', 'Last line']);
  });
}

test('clicks into different places of the frozen text: what is typed after each is there', async ({ page, request }) => {
  const { plan, net } = await dropped(page, request, ['One', 'Two', 'Three'].map(line), 'Two');
  await page.keyboard.type(' b');
  const clickBehind = async (text: string) => {
    const box = (await bodyOf(page).getByText(text, { exact: true }).boundingBox())!;
    await page.mouse.click(box.x + box.width - 2, box.y + box.height / 2);
  };
  await clickBehind('Three');
  await page.keyboard.type(' c');
  await clickBehind('One');
  await page.keyboard.type(' a');
  await clickBehind('Three');
  await page.keyboard.type('!');
  net.restore();
  await untilOver(page, 'live');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['One a', 'Two b', 'Three c!!']);
});

test('in the frozen text words can be selected, and links, boxes and the other mouse button do what they always do', async ({ page, request }) => {
  const link = { type: 'paragraph', content: [{ type: 'text', text: 'a link', marks: [{ type: 'link', attrs: { href: 'https://example.com/' } }] }] };
  const box = { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'text', text: 'a box' }] }] };
  await page.route('https://example.com/**', (route) => route.fulfill({ body: 'elsewhere' }));
  await page.context().route('https://example.com/**', (route) => route.fulfill({ body: 'elsewhere' }));
  const { plan, net } = await dropped(page, request, [line('Some words here'), link, box, line('Last line')]);
  await expect(field(page)).toBeFocused();
  await bodyOf(page).getByText('Some words here').dblclick({ position: { x: 8, y: 8 } });
  expect(await page.evaluate(() => window.getSelection()!.toString().trim())).toBe('Some');
  await expect(field(page)).toHaveCount(0);
  await bodyOf(page).getByText('Last line').click({ button: 'right' });
  await expect(field(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await bodyOf(page).getByText('a link').click();
  await expect(field(page)).toHaveCount(0);
  await bodyOf(page).getByRole('checkbox', { name: 'a box' }).click();
  await expect(field(page)).toHaveCount(0);
  await page.keyboard.type('xyz');
  net.restore();
  await expectEditable(page);
  await expectLines(request, plan, [page], ['Some words here', 'a link', 'a box', 'Last line']);
});

test('the mouse button goes down in the frozen text, and up when it can be typed in: the caret is there', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request);
  const box = (await bodyOf(page).boundingBox())!;
  await page.mouse.move(box.x + 300, box.y + 10);
  await page.mouse.down();
  await arrive();
  await page.mouse.up();
  await caretInBody(page);
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['First line!', 'Last line']);
});

test('the unseen field: named like the body, no stop for Tab, nothing moves, and gone when the body can be typed in', async ({ page, request }) => {
  const { net } = await live(page, request, Array.from({ length: 80 }, (_, i) => line(`Line ${i}`)), 'Line 40');
  await bodyOf(page).getByText('Line 40').evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const scrolled = () => bodyOf(page).getByText('Line 40').boundingBox();
  const before = await scrolled();
  await net.drop('no live editing');
  await expectFrozen(page);
  await expect(field(page)).toBeFocused();
  // As the body is: a text box, which has no name today, and will have the name of the body once that has one.
  for (const box of [field(page), bodyOf(page)]) {
    await expect(box).toHaveRole('textbox');
    await expect(box).toHaveAccessibleName('');
  }
  await page.keyboard.type('abc\n\nabc');
  expect(await scrolled(), 'the page has not moved').toEqual(before);
  await title(page).click();
  await expect(field(page)).toHaveCount(0);
  await bodyOf(page).evaluate((el) => el.setAttribute('aria-label', 'Name of the body'));
  await bodyOf(page).getByText('Line 41', { exact: true }).click();
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveAccessibleName('Name of the body');
  expect(await field(page).evaluate((el) => (el as HTMLElement).tabIndex), 'Tab passes it by').toBe(-1);
  net.restore();
  await expectEditable(page);
  await expect(field(page)).toHaveCount(0);
  await caretInBody(page);
});

/** What an input method does in Chromium: `text` is being composed, or null: what is composed is taken. */
async function composer(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return {
    compose: (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }),
    commit: (text: string) => cdp.send('Input.insertText', { text }),
  };
}

test('an accent or a character that is being composed is handed over when it is finished, once', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request, null);
  await bodyOf(page).click();
  const ime = await composer(page);
  await page.keyboard.type('caf');
  await ime.compose('´');
  await arrive();
  await page.waitForTimeout(300);
  expect(await shownLines(page), 'not in the middle of it').toEqual([]);
  await ime.commit('é');
  await caretInBody(page);
  await page.keyboard.type(' ');
  await ime.compose('に');
  await ime.compose('にほ');
  await ime.commit('日本');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['café 日本!']);
});

test('while something is being composed the page changes over twice, and then the person clicks into the text', async ({ page, request }) => {
  const { plan, net } = await dropped(page, request);
  const ime = await composer(page);
  await ime.compose('´');
  net.restore();
  await untilOver(page, 'live');
  await net.drop('no live editing');
  await expectFrozen(page);
  net.restore();
  await untilOver(page, 'live');
  await bodyOf(page).getByText('First line').click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['First line!', 'Last line´']);
});

test('Backspace, undo, bold and pasting work on what is collected, not on the text before it', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request);
  await title(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await page.keyboard.press('Enter');
  await page.keyboard.type('ab');
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('Backspace');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ControlOrMeta+z');
  await expect(field(page)).toHaveValue('');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('c');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('Backspace');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type('plaim');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('n ');
  await arrive();
  await expectLines(request, plan, [page], ['plain First line', 'Last line']);
  await expect(bodyOf(page).locator('strong')).toHaveCount(0);
  await expect(title(page)).toHaveValue(`${plan.title}X`);
});

test('Cmd+A and Cmd+Z while the page is being opened, with nothing typed in it yet: the title keeps its text, and the next letters go in front', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request);
  await title(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await page.keyboard.press('Enter');
  // There is no text to select yet, so the keys go on coming to the field. Anywhere else, a browser undoes the title.
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+z');
  await arrive();
  await page.keyboard.type('c ');
  await expectLines(request, plan, [page], ['c First line', 'Last line']);
  await expect(title(page)).toHaveValue(`${plan.title}X`);
});

test('the window loses the focus for a moment: the field keeps it, and what is in it', async ({ page, request }) => {
  const { plan, net } = await dropped(page, request);
  await page.keyboard.type(' ab');
  await field(page).evaluate((el) => el.dispatchEvent(new FocusEvent('blur'))); // the focused element stays the same
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('c');
  net.restore();
  await untilOver(page, 'live');
  await expectLines(request, plan, [page], ['First line', 'Last line abc']);
});

test('undo with nothing collected leaves the title alone', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request, null);
  await title(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type('X');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(title(page)).toHaveValue(`${plan.title}X`);
  await page.keyboard.type('a');
  await arrive();
  await expectLines(request, plan, [page], ['a']);
  await expect(title(page)).toHaveValue(`${plan.title}X`);
});

test('a paste arrives as plain text, in one piece', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { plan, arrive } = await opening(page, request, null);
  await page.evaluate(() => navigator.clipboard.write([new ClipboardItem({
    'text/html': new Blob(['<p><b>one</b></p><p>two</p>'], { type: 'text/html' }),
    'text/plain': new Blob(['one\ntwo'], { type: 'text/plain' }),
  })]));
  await bodyOf(page).click();
  await page.keyboard.type('zero ');
  await page.keyboard.press('ControlOrMeta+v');
  await arrive();
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['zero one', 'two!']);
  await expect(bodyOf(page).locator('strong')).toHaveCount(0);
});

test('something is pasted, and the person goes to the title: the focus stays there', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { plan, arrive } = await opening(page, request, null);
  await page.evaluate(() => navigator.clipboard.writeText('# one\n- two'));
  await bodyOf(page).click();
  await page.keyboard.press('ControlOrMeta+v');
  await title(page).click();
  await arrive();
  await page.waitForTimeout(200);
  await expect(title(page)).toBeFocused();
  await expectLines(request, plan, [page], ['# one', '- two']);
});

for (const how of ['live', 'REST'] as const) {
  test(`one undo takes back exactly what was handed over, ${how}`, async ({ page, request }) => {
    const { plan, net } = await dropped(page, request);
    await page.keyboard.type('- a');
    await page.keyboard.press('Enter');
    await page.keyboard.type('b, c');
    if (how === 'live') net.restore();
    // At once: an editor joins what is written within half a second into one step.
    await page.waitForFunction(() => document.activeElement?.closest('.ProseMirror[contenteditable=true]'), null, { timeout: 15_000 });
    await page.keyboard.type('later');
    await untilOver(page, how);
    await expect.poll(() => shownLines(page)).toEqual(['First line', 'Last line- a', 'b, clater']);
    await page.keyboard.press('ControlOrMeta+z');
    expect(await shownLines(page)).toEqual(['First line', 'Last line- a', 'b, c']);
    await page.keyboard.press('ControlOrMeta+z');
    expect(await shownLines(page)).toEqual(TEXT);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectLines(request, plan, [page], ['First line', 'Last line- a', 'b, c']);
  });
}

test('typed at the start of an empty line: a list and its next points, as always, and one undo', async ({ page, request }) => {
  const { plan, net } = await live(page, request);
  await page.keyboard.press('Enter');
  await expectLines(request, plan, [page], TEXT);
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('- a\nb');
  net.restore();
  await untilOver(page, 'live');
  await expect(bodyOf(page).locator('ul > li')).toHaveText(['a', 'b']);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(bodyOf(page).locator('ul > li')).toHaveCount(0);
  expect(await shownLines(page)).toEqual(TEXT);
});

/** Everything this browser writes into a page from now on, over REST and live. */
function writes(page: Page, net: Network): () => number {
  let saves = 0;
  page.on('request', (request) => {
    if (request.method() !== 'GET' && SAVES.test(new URL(request.url()).pathname)) saves += 1;
  });
  return () => saves + net.edits;
}

for (const how of ['live', 'over REST'] as const) {
  test(`nothing is stored because the focus is handed over, ${how}`, async ({ page, request }) => {
    const { plan, net, arrive } = await opening(page, request, null);
    const written = writes(page, net);
    await bodyOf(page).click();
    await page.keyboard.type('a');
    await page.keyboard.press('Backspace');
    if (how === 'over REST') await net.drop('no live editing');
    else await arrive();
    await untilOver(page, how === 'live' ? 'live' : 'REST');
    await caretInBody(page);
    await page.waitForTimeout(1_500);
    expect(written()).toBe(0);
    expect(await storedDoc(request, plan)).toEqual({ type: 'doc', content: [] });
  });
}

test('the text of the page is late: what is typed waits for it, and is not stored without it', async ({ page, request }) => {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, TEXT.map(line));
  const net = await Network.on(page);
  const written = writes(page, net);
  await net.drop('no live editing');
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  let reads = 0;
  await page.route(`**/api/pages/${plan.id}/blocks`, async (route) => {
    reads += 1;
    if (reads > 1) await held; // the first one is before the wait for live editing, and only for the comments
    await route.fallback();
  });
  await openAs(page, ann, plan);
  await expect(bodyOf(page)).toBeVisible();
  await bodyOf(page).click();
  await page.keyboard.type('abc');
  await expect.poll(() => reads, { timeout: 15_000 }).toBe(2);
  await page.waitForTimeout(1_500);
  expect(written(), 'REST has the page by now, and not its text').toBe(0);
  expect(await storedLines(request, plan)).toEqual(TEXT);
  letGo();
  await untilOver(page, 'REST');
  await page.keyboard.type('def');
  await expectLines(request, plan, [page], ['abcdefFirst line', 'Last line']);
});

async function lock(request: Request, plan: SafePage, locked = true): Promise<void> {
  const res = await request.patch(`/api/pages/${plan.id}`, { headers: authz(plan.owner), data: { locked } });
  expect(res.ok(), await res.text()).toBeTruthy();
}

test('the page is locked meanwhile: what was typed stands on the screen to be copied, and is stored only once it is unlocked', async ({ page, request }) => {
  test.setTimeout(60_000);
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, TEXT.map(line));
  const bob = await memberOf(request, plan, 'editor', 'Bob Editor');
  const net = await Network.on(page);
  await openAs(page, bob, plan);
  await untilOver(page, 'live');
  await putCaret(page, 'Last line', 'end');
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type(' abc');
  await lock(request, plan);
  net.restore();
  await expect.poll(() => shownLines(page)).toEqual(['First line', 'Last line abc']);
  await expectFrozen(page);
  await expect(field(page)).toHaveCount(0);
  await page.keyboard.type('def');
  await page.waitForTimeout(1_000);
  expect(await shownLines(page)).toEqual(['First line', 'Last line abc']);
  expect(await storedLines(request, plan)).toEqual(TEXT);

  // Unlocked again: the server looks every 15 s who may write. Then it takes these words, and what is typed after them.
  await lock(request, plan, false);
  await expect(bodyOf(page)).toHaveAttribute('contenteditable', 'true', { timeout: 20_000 });
  await putCaret(page, 'First line', 'end');
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['First line!', 'Last line abc']);
});

test('a page this person may only read: keys pressed while it opens go nowhere', async ({ page, request }) => {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, TEXT.map(line));
  const eve = await memberOf(request, plan, 'viewer', 'Eve Viewer');
  const net = await Network.on(page);
  net.slow = [];
  await openAs(page, eve, plan);
  await expect.poll(() => net.opened).toBe(1);
  await bodyOf(page).click();
  await page.keyboard.type('abc');
  for (const send of net.slow.splice(0)) send();
  net.slow = null;
  await expect.poll(() => shownLines(page)).toEqual(TEXT);
  await expect(field(page)).toHaveCount(0);
  await title(page).click();
  await page.keyboard.press('Enter');
  await expect(field(page)).toHaveCount(0);
  await bodyOf(page).click();
  await expect(field(page)).toHaveCount(0);
  await expectLines(request, plan, [page], TEXT);
});

for (const [role, lines] of [['editor', ['abcFirst line', 'Last line']], ['viewer', TEXT]] as const) {
  test(`a page is shared with a guest as ${role}, who types while it opens`, async ({ page, request }) => {
    const ann = await newUser(request, 'Ann Owner');
    const plan = await newSafePage(request, ann, TEXT.map(line));
    if (!(await serverHasGuests(request, ann))) {
      const res = await request.post(`/api/pages/${plan.id}/guests`, { headers: authz(ann), data: { email: 'nobody@example.com', role } });
      expect(res.status(), 'guests are off').toBe(404);
      return;
    }
    const guest = await guestOf(request, plan, role, 'Gwen Guest');
    const net = await Network.on(page);
    net.slow = [];
    await loginViaUi(page, guest);
    await page.getByText(plan.title).first().click();
    await expect.poll(() => net.opened).toBe(1);
    await bodyOf(page).click();
    await expect(field(page)).toHaveCount(role === 'editor' ? 1 : 0);
    await page.keyboard.type('abc');
    for (const send of net.slow.splice(0)) send();
    net.slow = null;
    await expectLines(request, plan, [page], [...lines]);
  });
}

test('a menu that opens while typing does not swallow what comes after it', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request, null);
  await bodyOf(page).click();
  await page.keyboard.type('hello @ann\nnext /to\nlast');
  await arrive();
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], ['hello @ann', 'next /to', 'last!']);
});

test('a page without any line of text: the letters get one, and the rest of the page stays', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request, [block('horizontalRule'), block('horizontalRule')]);
  await bodyOf(page).click();
  await page.keyboard.type('abc');
  await arrive();
  await expectLines(request, plan, [page], ['abc']);
  await expect(bodyOf(page).locator('hr + hr + p'), 'below the dividers').toHaveText('abc');
});

test('a divider is selected when the page freezes: the letters do not take its place', async ({ page, request }) => {
  const ann = await newUser(request, 'Ann Owner');
  const plan = await newSafePage(request, ann, [{ type: 'horizontalRule' } as never]);
  const net = await Network.on(page);
  await openAs(page, ann, plan);
  await untilOver(page, 'live');
  await bodyOf(page).locator('hr').click();
  await expect(bodyOf(page).locator('hr.ProseMirror-selectednode')).toHaveCount(1);
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('abc');
  net.restore();
  await untilOver(page, 'live');
  await expectLines(request, plan, [page], ['abc']);
  await expect(bodyOf(page).locator('hr')).toHaveCount(1);
});

for (const isWritten of [false, true]) {
  test(`a divider is selected, ${isWritten ? 'somebody else writes' : 'nobody writes'}, and nothing is typed: the next letter does not take its place`, async ({ page, request, browser }) => {
    const { plan, net } = await live(page, request, [line('One'), block('horizontalRule'), line('Two')], 'One');
    const other = await withBob(browser, request, plan);
    await bodyOf(page).locator('hr').click();
    await net.drop('no live editing');
    await expectFrozen(page);
    if (isWritten) await writesBehind(other, 'One');
    net.restore();
    await untilOver(page, 'live');
    await caretInBody(page);
    await page.keyboard.type('x');
    await expectBlocks(request, plan, [page, other], paragraphs(isWritten ? 'One b' : 'One', 'xTwo'));
    await expect(bodyOf(page).locator('hr')).toHaveCount(1);
    await other.close();
  });
}

test('a divider is selected, and somebody else takes it out: the letters get a line where it was', async ({ page, request, browser }) => {
  const { plan, net } = await live(page, request, [line('One'), block('horizontalRule'), line('Two'), line('Three')], 'One');
  const other = await withBob(browser, request, plan);
  await bodyOf(page).locator('hr').click();
  await net.drop('no live editing');
  await expectFrozen(page);
  await page.keyboard.type('mine');
  await putCaret(other, 'Two', 'start');
  await other.keyboard.press('Backspace');
  await expect(bodyOf(other).locator('hr')).toHaveCount(0);
  await isAtServer(request, plan, other);
  net.restore();
  await untilOver(page, 'live');
  await expectBlocks(request, plan, [page, other], paragraphs('One', 'mine', 'Two', 'Three'));
  await other.close();
});

/** The app calls this when the tab may be about to close. There is no way to it from outside, so it is looked up in the page. */
const putIn = (page: Page) => page.locator('.editor-body').first().evaluate((el) => {
  type Hook = { memoizedState: { putIn?: () => void; current?: { putIn?: () => void } } | null; next: Hook | null } | null;
  type Fiber = { memoizedState: Hook; return: Fiber | null };
  const key = Object.keys(el).find((name) => name.startsWith('__reactFiber$'))!;
  for (let fiber: Fiber | null = (el as unknown as Record<string, Fiber>)[key]; fiber; fiber = fiber.return) {
    for (let hook = fiber.memoizedState; hook && typeof hook === 'object' && 'next' in hook; hook = hook.next) {
      const state = hook.memoizedState;
      const found = [state, state?.current].find((one) => typeof one?.putIn === 'function');
      if (found) return found.putIn!();
    }
  }
  throw new Error('not found');
});

test('what waits for the text of a page is not put in before that is there, not even when the tab may be about to close', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request);
  await bodyOf(page).click();
  await page.keyboard.type('abc');
  await putIn(page);
  expect(await shownLines(page)).toEqual([]);
  await arrive();
  await page.keyboard.type('d');
  await expectLines(request, plan, [page], ['abcdFirst line', 'Last line']);
});

test('what waits is put into the frozen text at once when the tab may be about to close, and never a second time', async ({ page, request }) => {
  const { net } = await onRest(page, request);
  const before = net.opened;
  net.restore();
  await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 1);
  net.slow = [];
  await expect.poll(() => net.opened, { timeout: 20_000, intervals: [5] }).toBe(before + 2);
  await expectFrozen(page);
  await putIn(page);
  expect(await shownLines(page), 'nothing waits').toEqual(TEXT);
  await page.keyboard.type(' abc');
  await putIn(page);
  await putIn(page);
  expect(await shownLines(page)).toEqual(['First line', 'Last line abc']);
  await expectFrozen(page);
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('d');
  await title(page).click();
  await putIn(page);
  expect(await shownLines(page)).toEqual(['First line', 'Last line abcd']);
  await expect(title(page)).toBeFocused();
});

test('the person scrolls away and types: the place where they write comes back into view', async ({ page, request }) => {
  const { net } = await dropped(page, request, Array.from({ length: 80 }, (_, i) => line(`Line ${i}`)), 'Line 75');
  await title(page).evaluate((el) => el.scrollIntoView());
  await expect(bodyOf(page).getByText('Line 75')).not.toBeInViewport();
  await page.keyboard.type('abc');
  await expect(bodyOf(page).getByText('Line 75')).not.toBeInViewport();
  net.restore();
  await untilOver(page, 'live');
  await expect(bodyOf(page).getByText('Line 75abc')).toBeInViewport();
});

test('very much text while a page opens is there at once', async ({ page, request }) => {
  const { plan, arrive } = await opening(page, request, null);
  await bodyOf(page).click();
  const words = Array.from({ length: 400 }, (_, i) => `w${i}`).join(' ');
  await (await composer(page)).commit(words);
  await arrive();
  await page.keyboard.type('!');
  await expectLines(request, plan, [page], [`${words}!`]);
});
