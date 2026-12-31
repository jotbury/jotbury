import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { newUser } from '../helpers.ts';
import {
  backLive, bodyOf, expectEditable, expectFrozen, insertAtEnd, line, Network, newSafePage, openAs, passTimeUntil, putCaret,
  SAVES, type SafePage, storedDoc, storedLines, typeAtEnd, typeLine,
} from './live-page.ts';

// A release must be possible to take back. The version before 2026-12-22 opens a page empty and for reading only when an
// attribute in its live document is not what would be stored. Every page with a to-do that was touched in the new version
// was such a page, because of an `indent: 0` that the server had begun to accept. So all the ways to make a to-do or a
// code block write the attributes exactly as they are stored. Every other block: apps/api/test/collab-editor-schema.test.ts.

interface Json {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Json[];
}
type Written = Array<[string, Record<string, unknown>]>;

interface YNode {
  nodeName?: string;
  getAttributes(): Record<string, unknown>;
  toArray(): YNode[];
}
interface LiveEditor {
  extensionManager: { extensions: Array<{ name: string; options: { document: { getXmlFragment(name: string): YNode } } }> };
}

/** Every block of the live document with the attributes written there, in order. */
const written = (page: Page): Promise<Written> =>
  bodyOf(page).evaluate((el) => {
    const { extensions } = (el as unknown as { editor: LiveEditor }).editor.extensionManager;
    const walk = (parent: YNode): Written => parent.toArray().flatMap((child) => ('nodeName' in child ? [[child.nodeName!, child.getAttributes()] as Written[number], ...walk(child)] : []));
    return walk(extensions.find((extension) => extension.name === 'collaboration')!.options.document.getXmlFragment('default'));
  });

/** The same of the stored page. What is null there is not written in a live document. */
const stored = (node: Json): Written =>
  (node.content ?? []).filter(({ type }) => type !== 'text').flatMap((child) => [
    [child.type, Object.fromEntries(Object.entries(child.attrs ?? {}).filter(([, value]) => value !== null))] as Written[number],
    ...stored(child),
  ]);

/** `text`: what must be stored by now, so that nothing older is compared. */
async function expectOneSpelling(page: Page, request: APIRequestContext, plan: SafePage, text: string, what: string): Promise<void> {
  await expect(async () => {
    expect((await storedLines(request, plan)).join()).toContain(text);
    expect(await written(page), what).toEqual(stored((await storedDoc(request, plan)) as Json));
  }).toPass({ timeout: 10_000 });
}

async function pasteMarkdown(page: Page, text: string): Promise<void> {
  await bodyOf(page).evaluate((el, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', value);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

const todo = (text: string) => ({ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'text', text }] }] });

async function pageWithTodo(page: Page, request: APIRequestContext) {
  const owner = await newUser(request, 'Olive Owner');
  const plan = await newSafePage(request, owner, [line('Keep this text'), todo('milk')]);
  await page.clock.install();
  const net = await Network.on(page);
  await openAs(page, owner, plan);
  await expectEditable(page);
  await expectOneSpelling(page, request, plan, 'milk', 'opened');
  return { plan, net, box: bodyOf(page).locator('input[type=checkbox]').first() };
}

test('a to-do: ticked, typed in, a new one, indented and back again', async ({ page, request }) => {
  const { plan, box } = await pageWithTodo(page, request);
  await box.click();
  await expect(box).toBeChecked();
  await expectOneSpelling(page, request, plan, 'milk', 'ticked');
  await putCaret(page, 'milk', 'end');
  await page.keyboard.type(' and honey');
  await page.keyboard.press('Enter');
  await page.keyboard.type('bread');
  await expectOneSpelling(page, request, plan, 'bread', 'typed, and a new one');
  const indented = bodyOf(page).locator('li[data-indent="1"]');
  await page.keyboard.press('Tab');
  await expect(indented).toHaveCount(1);
  await expectOneSpelling(page, request, plan, 'bread', 'indented');
  await page.keyboard.press('Shift+Tab');
  await expect(indented).toHaveCount(0);
  await expectOneSpelling(page, request, plan, 'bread', 'back again');
  await page.clock.runFor(1_000); // what comes now is undone on its own
  await page.keyboard.press('Tab');
  await expect(indented).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(indented).toHaveCount(0);
  await expectOneSpelling(page, request, plan, 'bread', 'undone');
});

test('to-dos and code from the "/" menu, from Markdown and from ```ts', async ({ page, request }) => {
  const { plan } = await pageWithTodo(page, request);
  await insertAtEnd(page, [line('')]);
  await typeAtEnd(page, '/to-do');
  await page.locator('.slash-item').filter({ has: page.getByText('To-do list', { exact: true }) }).click();
  await page.keyboard.type('from the menu');
  await expectOneSpelling(page, request, plan, 'from the menu', 'from the menu');
  await insertAtEnd(page, [line('')]);
  await typeAtEnd(page, '');
  await pasteMarkdown(page, '- [ ] open\n- [x] done\n\n```js\nlet a = 1;\n```\n');
  await expectOneSpelling(page, request, plan, 'let a = 1;', 'pasted');
  await insertAtEnd(page, [line('')]);
  await typeAtEnd(page, '```ts ');
  await page.keyboard.type('let b = 2;');
  await expectOneSpelling(page, request, plan, 'let b = 2;', 'typed');
  const { content } = (await storedDoc(request, plan)) as Json;
  expect(content!.filter(({ type }) => type === 'codeBlock').map(({ attrs }) => attrs)).toEqual([{ language: 'javascript' }, { language: 'typescript' }]);
});

test('to-dos changed over REST and put into the new live document', async ({ page, request }) => {
  const { plan, net, box } = await pageWithTodo(page, request);
  await page.route(SAVES, (route) => (route.request().method() === 'GET' ? route.fallback() : route.fulfill({ status: 503, body: '{}' })));
  await net.drop('no live editing');
  await expectFrozen(page);
  await passTimeUntil(page, async () => (await bodyOf(page).getAttribute('contenteditable')) === 'true');
  await box.click();
  await putCaret(page, 'milk', 'end');
  await page.keyboard.press('Enter');
  await page.keyboard.type('bread');
  expect(await storedLines(request, plan)).toEqual(['Keep this text', 'milk']);
  net.restore();
  await backLive(page);
  await expectOneSpelling(page, request, plan, 'bread', 'put back');
  await expect(box).toBeChecked();
});
