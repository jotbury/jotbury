import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { cursorBehind, expectAccepted, expectSaved, openDocPage, paragraph, paste, pickSlashItem, type DocNode } from './editor-helpers.ts';

// A block without text of its own (a divider, a picture, a file …) stayed selected after it was put in, so the next
// letter typed replaced it; behind the menu's divider the letter replaced the list or the divider below.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const MP4 = Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0mp42isom', 'latin1');
const MP3 = Buffer.from('ID3\x03\0\0\0\0\0\0', 'latin1');

async function upload(page: Page, query: string, name: string, file: { name: string; mimeType: string; buffer: Buffer }): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await pickSlashItem(page, query, name);
  await (await chooser).setFiles(file);
}

async function address(page: Page, name: string, url: string): Promise<void> {
  await pickSlashItem(page, name, name);
  await page.getByLabel('URL').fill(url);
  await page.keyboard.press('Enter');
}

/** Every block without text that the "/" menu offers, and how a person puts it in. */
const BLOCKS: Record<string, (page: Page) => Promise<void>> = {
  horizontalRule: (page) => pickSlashItem(page, 'divider', 'Divider'),
  tableOfContents: (page) => pickSlashItem(page, 'toc', 'Table of contents'),
  mathBlock: (page) => pickSlashItem(page, 'equation', 'Equation'),
  embed: (page) => address(page, 'Embed', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
  bookmark: (page) => address(page, 'Bookmark', 'https://example.com/'),
  image: (page) => upload(page, 'image', 'Image', { name: 'a.png', mimeType: 'image/png', buffer: PNG }),
  video: (page) => upload(page, 'video', 'Video', { name: 'a.mp4', mimeType: 'video/mp4', buffer: MP4 }),
  audio: (page) => upload(page, 'audio', 'Audio', { name: 'a.mp3', mimeType: 'audio/mpeg', buffer: MP3 }),
  fileBlock: (page) => upload(page, 'file', 'File', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') }),
  pageLink: async (page) => {
    await pickSlashItem(page, 'link to page', 'Link to page');
    await page.locator('.page-picker-item').first().click();
  },
  databaseView: async (page) => {
    await page.keyboard.type('/database');
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name: 'Table start empty' }).click();
  },
};

const LIST: DocNode = { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('milk')] }] };
const LIST_LINE = 'bulletList(listItem(paragraph("milk")))';

/** Puts the cursor on the empty line below "above", and waits until the editor knows. */
async function toLineBelow(page: Page, editor: Locator): Promise<void> {
  await cursorBehind(editor, 'above');
  await page.keyboard.press('ArrowDown');
  await expect
    .poll(() => editor.evaluate((el) => (el as unknown as { editor: { state: { selection: { $from: { parent: { content: { size: number } } } } } } }).editor.state.selection.$from.parent.content.size))
    .toBe(0);
}

test.beforeEach(async ({ page }) => {
  await page.route(/^https:/, (route) => route.abort());
  await page.route('**/link-preview**', (route) =>
    route.fulfill({ json: { url: 'https://example.com/', title: 'Example', description: '', image: '', siteName: '' } }),
  );
});

for (const [type, insert] of Object.entries(BLOCKS)) {
  test(`${type} on an empty line: what is typed next stands below it, above the list`, async ({ page, request }) => {
    const opened = await openDocPage(page, request, [paragraph('above'), paragraph(), LIST]);
    const { user, pageId, editor, errors } = opened;
    await toLineBelow(page, editor);
    await insert(page);
    await expectSaved(request, user, pageId, `paragraph("above") ${type} paragraph ${LIST_LINE}`);
    await page.keyboard.type('next');
    await expectSaved(request, user, pageId, `paragraph("above") ${type} paragraph("next") ${LIST_LINE}`);
    await expectAccepted(request, opened);
    expect(errors).toEqual([]);
  });
}

test('the other ways to put a database in: a template, a link to one, a CSV file', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, [paragraph('above'), paragraph(), LIST]);
  await toLineBelow(page, editor);
  const pick = async (name: RegExp) => {
    await page.keyboard.type('/database');
    await page.keyboard.press('Enter');
    await page.getByRole('menuitem', { name }).click();
  };
  const databases = page.locator('.db-inline-db-node');

  await pick(/List of tasks/);
  await expect(databases).toHaveCount(1);
  await expect(editor).toBeFocused();
  await page.keyboard.type('one');
  await page.keyboard.press('Enter');

  await pick(/Link to an existing database/);
  await page.getByRole('dialog', { name: 'Link to database' }).getByRole('option').first().click();
  await expect(databases).toHaveCount(2);
  await expect(editor).toBeFocused();
  await page.keyboard.type('two');
  await page.keyboard.press('Enter');

  await pick(/Import from CSV/);
  const dialog = page.getByRole('dialog', { name: 'Import CSV' });
  await dialog.getByLabel('Choose a CSV file').setInputFiles({ name: 'a.csv', mimeType: 'text/csv', buffer: Buffer.from('Name\nmilk\n') });
  await dialog.getByRole('button', { name: /^Import/ }).click();
  await expect(databases).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(editor).toBeFocused();
  await page.keyboard.type('three');
  await expectSaved(
    request,
    user,
    pageId,
    `paragraph("above") databaseView paragraph("one") databaseView paragraph("two") databaseView paragraph("three") ${LIST_LINE}`,
  );
});

test('a divider above another divider: both stay', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, [paragraph('above'), paragraph(), { type: 'horizontalRule' }]);
  await toLineBelow(page, editor);
  await pickSlashItem(page, 'divider', 'Divider');
  await page.keyboard.type('next');
  await expectSaved(request, user, pageId, 'paragraph("above") horizontalRule paragraph("next") horizontalRule');
});

test('an empty line that is already below the new block is used, not doubled', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, [paragraph('above'), paragraph(), paragraph(), paragraph('below')]);
  await toLineBelow(page, editor);
  await pickSlashItem(page, 'divider', 'Divider');
  await page.keyboard.type('next');
  await expectSaved(request, user, pageId, 'paragraph("above") horizontalRule paragraph("next") paragraph("below")');
});

for (const [name, insert] of Object.entries({ 'a divider': BLOCKS.horizontalRule, 'an equation': BLOCKS.mathBlock, 'a link to a page': BLOCKS.pageLink })) {
  test(`${name} put in front of the text of a line: what is typed next stands in front of that text`, async ({ page, request }) => {
    const { user, pageId, editor } = await openDocPage(page, request, [paragraph('above'), paragraph('buy milk')]);
    await cursorBehind(editor, 'above');
    await page.keyboard.press('ArrowRight');
    await insert(page);
    const type = { 'a divider': 'horizontalRule', 'an equation': 'mathBlock', 'a link to a page': 'pageLink' }[name];
    await expectSaved(request, user, pageId, `paragraph("above") ${type} paragraph("buy milk")`);
    await page.keyboard.type('now ');
    await expectSaved(request, user, pageId, `paragraph("above") ${type} paragraph("now buy milk")`);
  });
}

for (const [name, data] of Object.entries({
  Markdown: { plain: '# Plan\n\nbuy milk\n\n---' },
  'a web page with a picture': { html: '<h1>Plan</h1><p>buy milk</p><img src="https://example.com/a.png"><hr>' },
})) {
  test(`${name} pasted, a divider at its end: what is typed next stands below it`, async ({ page, request }) => {
    await page.route('**/images/from-url', (route) => route.fulfill({ status: 400, json: { error: 'no' } }));
    const { user, pageId, editor } = await openDocPage(page, request, [paragraph('above'), paragraph(), LIST]);
    await toLineBelow(page, editor);
    await paste(editor, data);
    await expect(editor.locator('hr')).toHaveCount(1);
    await page.keyboard.type('next');
    await expectSaved(request, user, pageId, `paragraph("above") heading("Plan") paragraph("buy milk") horizontalRule paragraph("next") ${LIST_LINE}`);
  });
}

test('in a list item: the block and what is typed next stay in it', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, [LIST, paragraph('below')]);
  await cursorBehind(editor, 'milk');
  await page.keyboard.press('Enter');
  await pickSlashItem(page, 'equation', 'Equation');
  await page.keyboard.type('next');
  await expectSaved(
    request,
    user,
    pageId,
    'bulletList(listItem(paragraph("milk")) listItem(paragraph mathBlock paragraph("next"))) paragraph("below")',
  );
});
