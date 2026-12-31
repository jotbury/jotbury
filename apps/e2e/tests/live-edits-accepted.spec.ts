import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import { bodyOf, emptyLineAbove, expectEditable, line, newSafePage, openAs, type SafePage, shownLines, storedDoc, typeLine } from './live-page.ts';

// What people type and paste must never end the live session: the server refuses what it would store differently, and a
// refusal suspends the person from live editing on that page. Until 2026-12-22 ```mermaid did, and so did any link
// copied from a web page. Every test here works on a live page and ends by comparing it with what was stored.

interface Json {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: Json[];
}

/** Counts how often the server told this browser to start over, which is what a refusal looks like from here. */
function countRefusals(page: Page): () => number {
  let refusals = 0;
  page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && payload.includes('"reload"')) refusals += 1;
    });
  });
  return () => refusals;
}

/** Blocks, words and formatting, without the attributes. */
const shape = (node: Json): unknown => [node.type, node.text ?? '', (node.marks ?? []).map((mark) => mark.type).sort(), (node.content ?? []).map(shape)];
const all = (node: Json, type: string): Json[] => [...(node.type === type ? [node] : []), ...(node.content ?? []).flatMap((child) => all(child, type))];
const shownDoc = (page: Page): Promise<Json> => bodyOf(page).evaluate((el) => (el as unknown as { editor: { getJSON(): Json } }).editor.getJSON());

/** The live session is still the first one, and what is on the screen is what is stored. Returns the stored page. */
async function expectAccepted(page: Page, request: APIRequestContext, plan: SafePage, refusals: () => number): Promise<Json> {
  await expect.poll(async () => shape((await storedDoc(request, plan)) as Json), { timeout: 15_000 }).toEqual(shape(await shownDoc(page)));
  expect(refusals(), 'refused by the server').toBe(0);
  await expectEditable(page);
  return (await storedDoc(request, plan)) as Json;
}

async function paste(page: Page, data: Record<string, string>): Promise<void> {
  await bodyOf(page).evaluate((el, entries) => {
    const clipboardData = new DataTransfer();
    for (const [type, value] of Object.entries(entries)) clipboardData.setData(type, value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, data);
}

async function livePage(page: Page, request: APIRequestContext): Promise<{ plan: SafePage; refusals: () => number }> {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Keep this text')]);
  const refusals = countRefusals(page);
  await openAs(page, owner, plan);
  await expectEditable(page);
  return { plan, refusals };
}

for (const [typed, language] of [['```mermaid ', null], ['```text ', null], ['```js ', 'javascript'], ['~~~dockerfile ', null]] as const) {
  test(`typing ${typed.trim()} makes a code block and the page stays live`, async ({ page, request }) => {
    const { plan, refusals } = await livePage(page, request);
    await typeLine(page, typed);
    await page.keyboard.type('some code');
    const stored = await expectAccepted(page, request, plan, refusals);
    expect(all(stored, 'codeBlock').map((block) => block.attrs)).toEqual([{ language }]);
    expect(await shownLines(page)).toContain('Keep this text');
  });
}

for (const [mode, code, language] of [['typescriptreact', 'const a = <b>1</b>;', null], ['python', 'print(1)', 'python']] as const) {
  test(`${mode} code pasted from VS Code`, async ({ page, request }) => {
    const { plan, refusals } = await livePage(page, request);
    await typeLine(page, '');
    await paste(page, { 'text/plain': code, 'vscode-editor-data': JSON.stringify({ mode }) });
    const stored = await expectAccepted(page, request, plan, refusals);
    expect(all(stored, 'codeBlock').map((block) => [block.content?.[0].text, block.attrs])).toEqual([[code, { language }]]);
  });
}

test('a piece of a web page: links with a class, odd lists, wide cells, small headings, colours', async ({ page, request }) => {
  const { plan, refusals } = await livePage(page, request);
  await typeLine(page, '');
  await paste(page, {
    'text/html': `
      <h5>Small heading</h5><h6>Smaller heading</h6>
      <p>See <a href="https://example.com/a" class="button primary" rel="author" target="_self">the page</a>,
        <a href="/relative">a page nearby</a>, <a href="tel:123">a number</a>, <a href="mailto:me@example.com">me</a>
        and <span style="color: rgb(1,2,3)" data-wc-text="mauve">some <mark data-wc-bg="none">colour</mark></span>.</p>
      <ol type="a" start="0"><li>one</li></ol><ol type="i" start="99999999"><li>two</li></ol><ol start="x"><li>three</li></ol>
      <table><tr><td colspan="30" rowspan="0" colwidth="5">wide</td></tr></table>
      <pre><code class="language-mermaid">graph TD</code></pre>
      <h4 data-collapsible="true">Not a toggle</h4>`,
  });
  const stored = await expectAccepted(page, request, plan, refusals);
  const links = all(stored, 'text').flatMap((text) => (text.marks ?? []).filter((mark) => mark.type === 'link').map((mark) => [text.text, mark.attrs]));
  const safe = { target: '_blank', rel: 'noopener noreferrer nofollow' };
  expect(links).toEqual([['the page', { href: 'https://example.com/a', ...safe }], ['me', { href: 'mailto:me@example.com', ...safe }]]);
  const words = (await shownLines(page)).join(' ');
  for (const kept of ['Keep this text', 'Small heading', 'a page nearby', 'a number', 'colour', 'one', 'two', 'three', 'wide', 'graph TD', 'Not a toggle']) expect(words).toContain(kept);
});

test('a cell that says it is a thousand columns wide and 65000 rows high, pasted into a table', async ({ page, request }) => {
  // A handful of letters in the clipboard; the table got a cell for every column and row they speak of, and the tab died.
  test.setTimeout(20_000);
  const { plan, refusals } = await livePage(page, request);
  await typeLine(page, '');
  await paste(page, { 'text/html': '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>' });
  await bodyOf(page).locator('td', { hasText: 'a' }).click();
  // With the keys: where the table does not take the cell, the browser puts it in.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(async () => {
    const html = '<table><tr><td colspan="1000" rowspan="65000">huge</td></tr></table>';
    await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }) })]);
  });
  await page.keyboard.press('ControlOrMeta+v');
  await expect(bodyOf(page).getByText('huge')).toBeVisible();
  const stored = await expectAccepted(page, request, plan, refusals);
  const cells = all(stored, 'tableCell');
  expect(Math.max(...cells.flatMap(({ attrs }) => [attrs!.colspan as number, attrs!.rowspan as number]))).toBe(20);
  expect(cells.length).toBeLessThan(10);
  expect((await shownLines(page)).join(' ').match(/Keep this text|huge|\b[a-d]\b/g)).toEqual(['Keep this text', 'a', 'huge', 'b', 'c', 'd']);
});

test('Markdown: to-dos, code, deep headings, links and a table', async ({ page, request }) => {
  const { plan, refusals } = await livePage(page, request);
  await typeLine(page, '');
  await paste(page, {
    'text/plain': [
      '##### Deep heading', '', '- [ ] open', '- [x] done', '', '```js', 'let a = 1;', '```', '', '```mermaid', 'graph TD', '```', '',
      '7. seven', '8. eight', '', '[a site](https://example.com) and [a file](./file.md)', '', '| a | b |', '| - | - |', '| 1 | 2 |', '',
    ].join('\n'),
  });
  const stored = await expectAccepted(page, request, plan, refusals);
  expect(all(stored, 'taskItem').map((item) => item.attrs)).toEqual([{ checked: false }, { checked: true }]);
  expect(all(stored, 'codeBlock').map((block) => block.attrs)).toEqual([{ language: 'javascript' }, { language: null }]);
});

test('every slash menu item that needs nothing else', async ({ page, request }) => {
  const { plan, refusals } = await livePage(page, request);
  // These ask for a file, an address, a page or a prompt first; what they put on the page is in collab-editor-schema.test.ts.
  const asks = ['Improve writing', 'Fix grammar', 'Simplify text', 'Ask AI', 'Page', 'Link to page', 'Image', 'Video', 'Audio', 'File', 'Bookmark', 'Embed', 'Equation', 'Database'];
  await typeLine(page, '/');
  const items = page.locator('.slash-item .slash-item-label');
  await expect(items.first()).toBeVisible();
  const labels = (await items.allInnerTexts()).filter((label) => !asks.some((ask) => label === ask || (ask === 'Database' && /database/i.test(label))));
  expect(labels).toEqual(expect.arrayContaining(['Heading 4', 'To-do list', 'Toggle list', 'Callout', 'Table', 'Code', 'Table of contents']));
  await page.keyboard.press('Backspace');
  for (const label of labels) {
    // Always on a line of its own above the first text, whatever the item before it left behind. Not with the arrow key:
    // the editor hears of that a moment later, and now and then the "/" was typed in front of the text.
    await emptyLineAbove(page, 'Keep this text');
    await page.keyboard.type('/');
    await page.locator('.slash-item').filter({ has: page.getByText(label, { exact: true }) }).first().click();
    await expect(page.locator('.slash-menu')).toHaveCount(0);
  }
  await expectAccepted(page, request, plan, refusals);
  expect(await shownLines(page)).toContain('Keep this text');
});
