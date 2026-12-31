import type { APIRequestContext, Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser, type TestUser } from '../helpers.ts';
import {
  authz, bodyOf, expectEditable, line, memberOf, Network, newSafePage, openAs, passTimeUntil, putCaret, shownLines, storedDoc, storedLines, typeAtEnd,
  type SafePage,
} from './live-page.ts';

// One person adds a column while another adds a row: the new row is one cell short, since neither could know of the other.
// Every open browser then put an empty cell into it by itself, live editing kept them all, and the table grew by hundreds
// of columns a second. Now the last cell of the short row is made wider, which any number of browsers can do at once.

type DocNode = Awaited<ReturnType<typeof storedDoc>>;

/** A table by its rows. A cell is its text, with its width in front where it is more than one column: "2:text". */
function table(...rows: string[][]): DocNode {
  const cell = (written: string): DocNode => {
    const [, colspan = '1', text] = /^(?:(\d+):)?(.*)$/.exec(written)!;
    return { type: 'tableCell', attrs: { colspan: Number(colspan), rowspan: 1, colwidth: null }, content: [line(text)] };
  };
  return { type: 'table', content: rows.map((cells) => ({ type: 'tableRow', content: cells.map(cell) })) };
}

const written = (width: number, text: string) => (width > 1 ? `${width}:${text}` : text);

const shownTable = (page: Page): Promise<string[][]> =>
  page.locator('.ProseMirror table').first().evaluate((el) =>
    [...(el as HTMLTableElement).rows].map((row) =>
      [...row.cells].map((cell) => {
        const copy = cell.cloneNode(true) as HTMLElement;
        copy.querySelectorAll('.collaboration-cursor__caret').forEach((caret) => caret.remove());
        const text = (copy.textContent ?? '').replace(/[\u2060\u200b]/g, '');
        return cell.colSpan > 1 ? `${cell.colSpan}:${text}` : text;
      }),
    ),
  );

async function storedTable(request: APIRequestContext, page: SafePage): Promise<string[][]> {
  const textOf = (node: DocNode): string => node.text ?? (node.content ?? []).map(textOf).join('');
  const stored = (await storedDoc(request, page)).content!.find(({ type }) => type === 'table')!;
  return stored.content!.map((row) => (row.content ?? []).map((cell) => written(Number(cell.attrs!.colspan), textOf(cell))));
}

/** Everything on the live connection takes 20 to 60 ms each way, as between a home and the server. `hold`: what this
 *  browser sends waits until `release`, so that two people can do something at the same moment. `joined`: how many times this
 *  browser has joined the page. */
async function farAway(page: Page) {
  const line = { hold: false, release: () => {}, joined: 0 };
  const waiting: Array<() => void> = [];
  line.release = () => {
    line.hold = false;
    for (const send of waiting.splice(0)) send();
  };
  /** In the order they were sent. */
  const later = () => {
    let free = 0;
    return (send: () => void) => {
      free = Math.max(free, Date.now() + 20 + Math.random() * 40);
      setTimeout(send, free - Date.now());
    };
  };
  await page.routeWebSocket(/\/api\/collab\//, (ws) => {
    line.joined += 1;
    const server = ws.connectToServer();
    const [up, down] = [later(), later()];
    ws.onMessage((message) => {
      const send = () => up(() => server.send(message));
      if (line.hold) waiting.push(send);
      else send();
    });
    server.onMessage((message) => down(() => ws.send(message)));
  });
  return line;
}

/** Runs in the browser: the number that Yjs draws for it is in the upper half (1) or in the lower one (0). */
function numbered(half: number): void {
  const draw = crypto.getRandomValues.bind(crypto);
  crypto.getRandomValues = (array) => {
    draw(array);
    if (array instanceof Uint32Array && array.length === 1) array[0] = (array[0] >>> 1) + half * 2 ** 31;
    return array;
  };
}

/** Everybody has the page open, each in a browser of their own. `rank`: whether the first one has the highest number. */
async function together(browser: Browser, request: APIRequestContext, names: string[], content: DocNode[], rank?: 0 | 1) {
  const owner = await newUser(request, names[0]);
  const plan = await newSafePage(request, owner, content);
  const people: Array<{ page: Page; line: Awaited<ReturnType<typeof farAway>> }> = [];
  for (const [i, name] of names.entries()) {
    const user: TestUser = i === 0 ? owner : await memberOf(request, plan, 'editor', name);
    const page = await (await browser.newContext()).newPage();
    if (rank !== undefined) await page.addInitScript(numbered, i === 0 ? rank : 1 - rank);
    people.push({ page, line: await farAway(page) });
    await openAs(page, user, plan);
  }
  for (const { page } of people) await expectEditable(page);
  return { plan, people };
}

/** The last lines of the page, one for each person. */
const LINES = ['First:', 'Second:', 'Third:'];

/** Everybody types in a line of their own at the same time. Afterwards every word is there and everybody's table has these `rows`. */
async function typeAtOnce(request: APIRequestContext, plan: SafePage, screens: Page[], rows: string[][]): Promise<void> {
  await Promise.all(
    screens.map(async (page, i) => {
      await putCaret(page, LINES[i], 'end');
      await page.keyboard.type(' a few words, letter by letter', { delay: 30 });
    }),
  );
  const lines = screens.map((_, i) => `${LINES[i]} a few words, letter by letter`);
  for (const page of screens) {
    await expect.poll(async () => (await shownLines(page)).slice(-lines.length)).toEqual(lines);
    await expect.poll(() => shownTable(page)).toEqual(rows);
  }
  await expect.poll(async () => (await storedLines(request, plan)).slice(-lines.length), { timeout: 10_000 }).toEqual(lines);
  expect(await storedTable(request, plan), 'stored as it is shown').toEqual(rows);
}

/** Chooses in the right-click menu of the `n`th cell of the table, counted from 0. */
async function chooseInCell(page: Page, n: number, action: string): Promise<void> {
  await bodyOf(page).locator('td').nth(n).click({ button: 'right' });
  await page.getByRole('menuitem', { name: action }).click();
}

test('one person adds a column while another adds a row: the table has that column and that row, and no more while both type on', async ({ browser, request }) => {
  const { plan, people } = await together(browser, request, ['Ann', 'Ben'], [table(['a', 'b'], ['c', 'd']), line(LINES[0]), line(LINES[1])]);
  const [ann, ben] = people;
  for (const { line } of people) line.hold = true;
  await chooseInCell(ann.page, 1, 'Add column right');
  await chooseInCell(ben.page, 2, 'Add row below');
  await expect.poll(() => shownTable(ann.page)).toEqual([['a', 'b', ''], ['c', 'd', '']]);
  await expect.poll(() => shownTable(ben.page)).toEqual([['a', 'b'], ['c', 'd'], ['', '']]);
  for (const { line } of people) line.release();
  const rows = [['a', 'b', ''], ['c', 'd', ''], ['', '2:']];
  for (const { page } of people) await expect.poll(() => shownTable(page)).toEqual(rows);
  await typeAtOnce(request, plan, people.map(({ page }) => page), rows);

  // The wide cell is a cell like any other, and goes with the column that the other rows have more.
  await bodyOf(ben.page).locator('td').last().click();
  await ben.page.keyboard.type('in the wide cell');
  await expect.poll(() => shownTable(ann.page)).toEqual([['a', 'b', ''], ['c', 'd', ''], ['', '2:in the wide cell']]);
  await chooseInCell(ann.page, 2, 'Delete column');
  for (const { page } of people) await expect.poll(() => shownTable(page)).toEqual([['a', 'b'], ['c', 'd'], ['', 'in the wide cell']]);
});

// Every browser makes the uneven table even by setting the same width. Yjs keeps the one of the browser with the highest number.
// Either way the undo takes back the column: the repair is no step of anybody's undo (undo-repairs.spec.ts).
for (const [whose, rank] of [['the one who takes the column back', 1], ['somebody else', 0]] as const) {
  test(`a column and a row at once, made even by all three, the width of ${whose} counted, and the column is taken back: nobody is sent away`, async ({ browser, request }) => {
    const { plan, people } = await together(browser, request, ['Ann', 'Ben', 'Cem'], [table(['a', 'b'], ['c', 'd']), ...LINES.map(line)], rank);
    const [ann, ben] = people;
    const screens = people.map(({ page }) => page);
    for (const { line } of people) line.hold = true;
    await chooseInCell(ann.page, 1, 'Add column right');
    await chooseInCell(ben.page, 2, 'Add row below');
    for (const { line } of people) line.release();
    for (const page of screens) await expect.poll(() => shownTable(page)).toEqual([['a', 'b', ''], ['c', 'd', ''], ['', '2:']]);
    await ann.page.waitForTimeout(1_500); // what happens sooner after a change is undone together with it
    await ann.page.keyboard.press('ControlOrMeta+z');
    await ann.page.waitForTimeout(1_000); // nobody types: the next letter would send the width along with it
    await typeAtOnce(request, plan, screens, [['a', 'b'], ['c', 'd'], ['', '']]);
    expect(people.map(({ line }) => line.joined), 'everybody stayed').toEqual([1, 1, 1]);
  });
}

test('three people open a page that was stored with an uneven table and type outside it: the table does not grow', async ({ browser, request }) => {
  const { plan, people } = await together(browser, request, ['Ann', 'Ben', 'Cem'], [table(['a', 'b', 'c'], ['d', 'e', 'f'], ['g', 'h']), ...LINES.map(line)]);
  await typeAtOnce(request, plan, people.map(({ page }) => page), [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', '2:h']]);
});

test('without live editing, an uneven table is stored as the screen shows it', async ({ page, request }) => {
  const owner = await newUser(request, 'Ann');
  const plan = await newSafePage(request, owner, [table(['a', 'b', 'c'], ['d', 'e']), line('below')]);
  const net = await Network.on(page);
  await net.drop('no live editing');
  await page.clock.install();
  await openAs(page, owner, plan);
  await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
  const rows = [['a', 'b', 'c'], ['d', '2:e']];
  expect(await shownTable(page)).toEqual(rows);
  await typeAtEnd(page, ' the table');
  await passTimeUntil(page, async () => (await storedLines(request, plan)).includes('below the table'));
  expect(net.opened).toBe(0);
  expect(await storedTable(request, plan)).toEqual(rows);
  expect(await shownTable(page)).toEqual(rows);
});

test('a visitor who may edit a public page: an uneven table is stored as their screen shows it', async ({ page, request }) => {
  const owner = await newUser(request, 'Ann');
  const plan = await newSafePage(request, owner, [table(['a', 'b', 'c'], ['d', 'e']), line('below')]);
  const shared = await request.post(`/api/pages/${plan.id}/share`, { headers: authz(owner), data: { permission: 'edit' } });
  await page.goto(`/p/${((await shared.json()) as { token: string }).token}`);
  await expect(bodyOf(page)).toHaveAttribute('contenteditable', 'true');
  await typeAtEnd(page, ' the table');
  await expect.poll(async () => (await storedLines(request, plan)).includes('below the table')).toBe(true);
  const rows = [['a', 'b', 'c'], ['d', '2:e']];
  expect(await shownTable(page)).toEqual(rows);
  expect(await storedTable(request, plan)).toEqual(rows);
});

test('a table with a wide last cell is whole in the page history and on the public page', async ({ page, browser, request }) => {
  const owner = await newUser(request, 'Ann');
  const rows = [['a', 'b', 'c'], ['d', 'e', 'f'], ['g', '2:h']];
  const plan = await newSafePage(request, owner, [table(...rows), line('below')]);
  const shared = await request.post(`/api/pages/${plan.id}/share`, { headers: authz(owner), data: {} });
  expect(shared.ok(), await shared.text()).toBeTruthy();
  const { token } = (await shared.json()) as { token: string };

  await openAs(page, owner, plan);
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Page history' }).click();
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`/p/${token}`);

  for (const [where, shown] of [['history', page.locator('.history-doc-preview')], ['public page', visitor.locator('body')]] as const) {
    const cells = shown.locator('table td');
    await expect(cells, where).toHaveText(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    const right = async (n: number) => {
      const box = (await cells.nth(n).boundingBox())!;
      return Math.round(box.x + box.width);
    };
    expect(Math.abs((await right(7)) - (await right(5))), `${where}: the last cell reaches the edge of the table`).toBeLessThanOrEqual(1);
  }
});
