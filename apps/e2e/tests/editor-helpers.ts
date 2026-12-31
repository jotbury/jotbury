import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { loginViaUi, newUser, okay, uniqueTitle, type TestUser } from '../helpers.ts';

/** A node of a stored page document. */
export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
  content?: DocNode[];
}

export const text = (value: string): DocNode => ({ type: 'text', text: value });
export const paragraph = (value = ''): DocNode => ({ type: 'paragraph', ...(value ? { content: [text(value)] } : {}) });

const authz = (user: TestUser) => ({ Authorization: `Bearer ${user.accessToken}` });

export async function workspaceIdOf(request: APIRequestContext, user: TestUser): Promise<string> {
  const res = await request.get('/api/workspaces', { headers: authz(user) });
  await okay(res);
  return ((await res.json()) as { id: string }[])[0].id;
}

/** A page of `user`, made through the API, holding `blocks` (none: an empty page). */
export async function createDocPage(request: APIRequestContext, user: TestUser, blocks: DocNode[] = [], workspaceId?: string): Promise<string> {
  const created = await request.post('/api/pages', {
    headers: authz(user),
    data: { workspaceId: workspaceId ?? (await workspaceIdOf(request, user)), title: uniqueTitle('Editor') },
  });
  await okay(created);
  const { id } = (await created.json()) as { id: string };
  if (blocks.length > 0) {
    const saved = await request.post('/api/blocks', {
      headers: authz(user),
      data: { pageId: id, type: 'doc', content: JSON.stringify({ type: 'doc', content: blocks }) },
    });
    await okay(saved);
  }
  return id;
}

/** The page's document as the server has it now, or null while nothing is saved. */
export async function savedDoc(request: APIRequestContext, user: TestUser, pageId: string): Promise<DocNode | null> {
  const res = await request.get(`/api/pages/${pageId}/blocks`, { headers: authz(user) });
  await okay(res);
  const doc = ((await res.json()) as { type: string; content: string }[]).find((b) => b.type === 'doc');
  return doc ? (JSON.parse(doc.content) as DocNode) : null;
}

/** A document as one line, for example `paragraph("a") taskList(taskItem("b"))`. Attributes and marks are left out. */
export function outline(doc: DocNode | null): string {
  const one = (node: DocNode): string =>
    node.type === 'text' ? JSON.stringify(node.text) : `${node.type}${node.content?.length ? `(${node.content.map(one).join(' ')})` : ''}`;
  return (doc?.content ?? []).map(one).join(' ');
}

/** Waits until the server has the document that `outline` writes as `expected`. */
export async function expectSaved(request: APIRequestContext, user: TestUser, pageId: string, expected: string): Promise<void> {
  await expect.poll(async () => outline(await savedDoc(request, user, pageId)), { timeout: 10_000 }).toBe(expected);
}

/** A page opened by openDocPage. */
export interface OpenedPage {
  user: TestUser;
  pageId: string;
  editor: Locator;
  /** Every error the page raised. */
  errors: string[];
  /** See countRefusals. */
  refusals: () => number;
}

/** Counts from now on how often the live server told this browser to start over, which is what a refused edit looks like. */
export function countRefusals(page: Page): () => number {
  let refusals = 0;
  page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && payload.includes('"reload"')) refusals += 1;
    });
  });
  return () => refusals;
}

/** The page is edited live: what is typed goes to the server as it is typed, not as a save of the whole page. */
export const isLive = (editor: Locator): Promise<boolean> =>
  editor.evaluate(
    (el) =>
      // None for a moment, while the editor is replaced by the one that is live.
      (el as unknown as { editor?: { extensionManager: { extensions: { name: string }[] } } }).editor?.extensionManager.extensions.some(
        ({ name }) => name === 'collaboration',
      ) ?? false,
  );

/**
 * Signs in and opens a new page holding `blocks`, edited live as in production.
 * `live: false` answers "live editing is off" (404) to the ticket request, which is what a server without live editing
 * answers: the page is then saved over REST.
 */
export async function openDocPage(
  page: Page,
  request: APIRequestContext,
  blocks: DocNode[] = [],
  { live = true }: { live?: boolean } = {},
): Promise<OpenedPage> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const refusals = countRefusals(page);
  const user = await newUser(request);
  const pageId = await createDocPage(request, user, blocks);
  if (!live) {
    await page.route('**/api/collab/ticket', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
  }
  await loginViaUi(page, user);
  await page.goto(`/page/${pageId}`);
  const editor = page.locator('.ProseMirror[contenteditable="true"]');
  await expect(editor).toBeVisible();
  await expect.poll(() => isLive(editor), { message: 'edited live' }).toBe(live);
  return { user, pageId, editor, errors, refusals };
}

/** The live server took every edit: none was refused, the page is still edited live, and what is on the screen is stored. */
export async function expectAccepted(request: APIRequestContext, opened: Omit<OpenedPage, 'errors'>): Promise<void> {
  const { user, pageId, editor, refusals } = opened;
  const shown = () => editor.evaluate((el) => (el as unknown as { editor: { getJSON: () => DocNode } }).editor.getJSON());
  await expect.poll(async () => outline(await savedDoc(request, user, pageId)) === outline(await shown()), { timeout: 10_000 }).toBe(true);
  expect(refusals(), 'refused by the server').toBe(0);
  expect(await isLive(editor), 'still edited live').toBe(true);
}

/**
 * Puts the cursor behind the text of the paragraph that reads `value`, and waits until the editor knows: it learns of a
 * click a moment after the browser does, and a key pressed in that moment acts on the old place.
 */
export async function cursorBehind(editor: Locator, value: string): Promise<void> {
  await editor.locator('p', { hasText: value }).click();
  await expect
    .poll(() =>
      editor.evaluate((el) => {
        const { $from } = (el as unknown as { editor: { state: { selection: { $from: { parent: { textContent: string }; parentOffset: number } } } } }).editor.state.selection;
        return $from.parent.textContent.slice(0, $from.parentOffset);
      }),
    )
    .toBe(value);
}

/** Types `/query` at the cursor and picks the item called exactly `name`. */
export async function pickSlashItem(page: Page, query: string, name: string): Promise<void> {
  await page.keyboard.type(`/${query}`);
  await page
    .getByRole('menu', { name: 'Insert block' })
    .getByRole('menuitem')
    .filter({ has: page.getByText(name, { exact: true }) })
    .click();
}

/** Pastes into the editor, as the browser does it: `html` and `plain` are what the clipboard holds. */
export async function paste(editor: Locator, data: { html?: string; plain?: string }): Promise<void> {
  await editor.evaluate((el, { html, plain }) => {
    const clipboardData = new DataTransfer();
    if (html !== undefined) clipboardData.setData('text/html', html);
    if (plain !== undefined) clipboardData.setData('text/plain', plain);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, data);
}
