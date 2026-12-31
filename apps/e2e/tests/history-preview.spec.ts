import { randomUUID } from 'node:crypto';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { createDocPage, paragraph, text, type DocNode } from './editor-helpers.ts';
import { loginViaUi, newUser, type TestUser } from '../helpers.ts';
import { authz, bodyOf, expectEditable, newSafePage, saveOverRest } from './live-page.ts';

// The preview of the version history had its own, older list of blocks. A version with anything newer in it, even one link,
// showed an empty page.

const node = (type: string, attrs?: Record<string, unknown>, ...content: DocNode[]): DocNode => ({
  type,
  ...(attrs ? { attrs } : {}),
  ...(content.length ? { content } : {}),
});
const marked = (value: string, type: string, attrs?: Record<string, unknown>): DocNode => ({ ...text(value), marks: [{ type, ...(attrs ? { attrs } : {}) }] });

/** One of every block and format the editor can make. */
const everything = (ids: { database: string; page: string }): DocNode[] => [
  node('tableOfContents'),
  node('heading', { level: 2 }, text('A heading')),
  node('paragraph', undefined, marked('bold', 'bold'), marked('italic', 'italic'), marked('struck', 'strike'), marked('code', 'code')),
  node('paragraph', undefined, marked('underlined', 'underline'), marked('red', 'textStyle', { color: 'red' }), marked('lit', 'highlight', { color: 'yellow' })),
  node('paragraph', undefined, marked('a link', 'link', { href: 'https://example.com/' }), node('hardBreak'), marked('second line', 'bold')),
  node(
    'paragraph',
    undefined,
    node('mention', { kind: 'page', id: ids.page, label: 'A mentioned page' }),
    node('mention', { kind: 'date', id: '2026-12-24', label: 'Christmas Eve' }),
    node('mathInline', { latex: 'x^2' }),
  ),
  node('bulletList', undefined, node('listItem', undefined, paragraph('a bullet'))),
  node('orderedList', { start: 1 }, node('listItem', undefined, paragraph('a number'))),
  node('taskList', undefined, node('taskItem', { checked: true, indent: 0 }, text('a to-do'))),
  node('toggle', { open: true }, node('toggleSummary', undefined, text('a toggle')), node('toggleContent', undefined, paragraph('in the toggle'))),
  node('blockquote', undefined, paragraph('a quote')),
  node('callout', { icon: '💡', color: 'blue' }, text('a callout')),
  node('codeBlock', { language: 'javascript' }, text('const a = 1;')),
  node('horizontalRule'),
  node('table', undefined, node('tableRow', undefined, node('tableHeader', undefined, paragraph('a head'))), node('tableRow', undefined, node('tableCell', undefined, paragraph('a cell')))),
  node('columnList', undefined, node('column', undefined, paragraph('left')), node('column', undefined, paragraph('right'))),
  node('mathBlock', { latex: 'E=mc^2' }),
  node('bookmark', { url: 'https://example.com/', title: 'A bookmark', description: 'What it is about', image: '', siteName: 'Example' }),
  node('embed', { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', provider: 'youtube' }),
  node('image', { imageId: randomUUID(), alt: 'A picture' }),
  node('video', { fileId: randomUUID(), caption: 'About the video' }),
  node('audio', { fileId: randomUUID(), caption: 'About the sound' }),
  node('fileBlock', { fileId: randomUUID(), caption: 'About the file' }),
  node('pageLink', { pageId: ids.page }),
  node('databaseView', { databaseId: ids.database, viewId: null }),
  node('heading', { level: 1, collapsible: true, open: false }, text('A folded heading')),
  paragraph('under the folded heading'),
];

const VERSION = /\/versions\/[^/]+\?/;

const namesIn = (doc: DocNode): string[] => [doc.type, ...(doc.marks ?? []).map((m) => m.type), ...(doc.content ?? []).flatMap(namesIn)];

/** Runs in the page: what the editor behind this element holds, and every name its schema knows. */
const editorOf = (body: Locator) =>
  body.evaluate((el) => {
    const { editor } = el as unknown as { editor: { getJSON(): unknown; schema: { nodes: object; marks: object } } };
    return { doc: editor.getJSON(), names: [...Object.keys(editor.schema.nodes), ...Object.keys(editor.schema.marks)] };
  });

async function openHistory(page: Page, user: TestUser, pageId: string): Promise<Locator> {
  await page.route(/^https:/, (route) => route.abort()); // the embedded video is not asked for in a test
  await loginViaUi(page, user);
  await page.goto(`/page/${pageId}`);
  await expectEditable(page);
  await page.getByRole('button', { name: 'Page options' }).click();
  await page.getByRole('menuitem', { name: 'Page history' }).click();
  return page.locator('.history-doc-preview');
}

async function newDatabase(request: APIRequestContext, user: TestUser): Promise<string> {
  const [workspace] = (await (await request.get('/api/workspaces', { headers: authz(user) })).json()) as { id: string }[];
  const res = await request.post(`/api/workspaces/${workspace.id}/databases`, { headers: authz(user), data: { name: 'Orders' } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

test('the preview of an old version shows every block and format the editor can make', async ({ page, request }) => {
  const user = await newUser(request, 'Hanna');
  const linked = await createDocPage(request, user);
  const database = await newDatabase(request, user);
  const pageId = await createDocPage(request, user, everything({ database, page: linked }));
  const shown = await openHistory(page, user, pageId);

  for (const words of [
    'A heading', 'bold', 'italic', 'struck', 'underlined', 'red', 'lit', 'second line', 'A mentioned page', 'Christmas Eve', 'a bullet',
    'a number', 'a to-do', 'a toggle', 'in the toggle', 'a quote', 'a callout', 'const a = 1;', 'a head', 'a cell', 'left', 'right',
    'What it is about', 'About the video', 'About the sound', 'About the file', 'Linked page', 'under the folded heading',
  ]) {
    await expect(shown.getByText(words, { exact: true }).first(), words).toBeVisible();
  }
  await expect(shown.getByRole('link', { name: 'a link' })).toHaveAttribute('href', 'https://example.com/');
  await expect(shown.locator('.edit2-toc-item')).toHaveText(['A heading', 'A folded heading']);
  await expect(shown.locator('.katex')).toHaveCount(2);

  // Nothing of the stored page is missing, and the list above has everything the editor of the page knows.
  const { doc, names } = await editorOf(bodyOf(page));
  const preview = await editorOf(shown.locator('.ProseMirror'));
  expect(namesIn(preview.doc as DocNode)).toEqual(namesIn(doc as DocNode));
  expect([...new Set([...namesIn(doc as DocNode), 'doc', 'text'])].sort()).toEqual([...new Set(names)].sort());

  // A database stands for itself: its rows are of today, not of the version, so they are neither asked for nor shown.
  await expect(shown.locator('.db-inline-db-node')).toHaveText('Database');
  await expect(bodyOf(page).locator('.db-inline-db-node').getByRole('tab').first()).toBeVisible();
});

test('the table of contents is the one of the version that is chosen', async ({ page, request }) => {
  const user = await newUser(request, 'Hanna');
  const plan = await newSafePage(request, user, null);
  const rename = async (title: string) => {
    const res = await request.patch(`/api/pages/${plan.id}`, { headers: authz(user), data: { title } });
    expect(res.ok(), await res.text()).toBeTruthy();
  };
  for (const name of ['First', 'Second']) {
    await saveOverRest(request, plan, [node('tableOfContents'), node('heading', { level: 1 }, text(`${name} plan`))] as Parameters<typeof saveOverRest>[2]);
    await rename(`${name} title`); // a new title is a version of its own
  }
  const shown = await openHistory(page, user, plan.id);
  const contents = shown.locator('.edit2-toc-item');
  await expect(shown.locator('h1')).toHaveText('Second plan');
  await expect(contents).toHaveText(['Second plan']);
  // Down the list, to the oldest version that has a plan.
  const versions = page.getByRole('listbox', { name: 'Version list' });
  await versions.focus();
  for (let i = 1; i < (await versions.getByRole('option').count()) && (await shown.locator('h1').textContent()) !== 'First plan'; i++) {
    const answered = page.waitForResponse((r) => VERSION.test(r.url()));
    await page.keyboard.press('ArrowDown');
    await answered;
    await expect(shown.locator('h1')).toBeVisible();
  }
  await expect(shown.locator('h1')).toHaveText('First plan');
  await expect(contents).toHaveText(['First plan']);
});

test('nothing in a stored version is run or loaded that a page would not', async ({ page, request }) => {
  const user = await newUser(request, 'Hanna');
  const pageId = await createDocPage(request, user, [paragraph('the page')]);
  const evil = 'javascript:window.stolen=1';
  const secret = randomUUID();
  // The server stores none of this; the preview does not rely on it.
  const content = node(
    'doc',
    undefined,
    node('paragraph', undefined, marked('bad link', 'link', { href: evil }), text('<img src=x onerror="window.stolen=1">')),
    node('image', { imageId: randomUUID(), src: 'https://evil.example/pixel.png' }),
    node('image', { imageId: 'https://evil.example/pixel.png' }),
    node('embed', { url: 'https://evil.example/frame', provider: 'youtube' }),
    node('embed', { url: evil, provider: 'youtube' }),
    node('bookmark', { url: evil, title: 'bad bookmark', description: '', image: 'https://evil.example/pixel.png', siteName: '' }),
    node('bookmark', { url: 'https://example.com/', title: 'good bookmark', description: '', image: 'https://evil.example/pixel.png', siteName: '' }),
    node('mathBlock', { latex: `\\href{${evil}}{x} \\includegraphics{https://evil.example/pixel.png}` }),
    node('paragraph', undefined, node('mention', { kind: 'page', id: secret, label: '' })),
    node('pageLink', { pageId: secret }),
    paragraph('the last line'),
  );
  const outside: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith('https:')) outside.push(r.url());
  });
  await page.route(VERSION, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...((await response.json()) as object), content } });
  });
  const shown = await openHistory(page, user, pageId);

  await expect(shown.getByText('the last line')).toBeVisible();
  await expect(shown.getByText('<img src=x onerror="window.stolen=1">')).toBeVisible(); // as text
  await expect(shown.locator('iframe, script, .ProseMirror img[src]')).toHaveCount(0);
  await expect(shown.getByRole('link')).toHaveText([/good bookmark/]);
  await expect(shown.locator('.edit2-mention-chip')).toContainText('Mention');
  expect(await shown.innerHTML()).not.toMatch(new RegExp(`${secret}|(href|src)="(javascript|https://evil)`));
  expect(outside).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { stolen?: number }).stolen)).toBeUndefined();
});
