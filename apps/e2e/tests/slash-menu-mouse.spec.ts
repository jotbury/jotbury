import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { painted } from './big-database.ts';
import { cursorBehind, expectSaved, openDocPage, outline, paragraph, type DocNode } from './editor-helpers.ts';

const cell = (type: string) => `${type}(paragraph)`;
const cells = (type: string) => `tableRow(${[1, 2, 3].map(() => cell(type)).join(' ')})`;
const column = 'column(paragraph)';

/** What each entry of the "/" menu makes of an empty line, or the name of what it opens. */
const ENTRIES: Record<string, { line: string } | { opens: string } | 'a file dialog'> = {
  'Ask AI': { opens: 'Ask AI' },
  'Improve writing': { opens: 'Selection AI tools' },
  'Fix grammar': { opens: 'Selection AI tools' },
  'Simplify text': { opens: 'Selection AI tools' },
  Text: { line: 'paragraph' },
  'Heading 1': { line: 'heading' },
  'Heading 2': { line: 'heading' },
  'Heading 3': { line: 'heading' },
  'Heading 4': { line: 'heading' },
  'Bulleted list': { line: 'bulletList(listItem(paragraph))' },
  'Numbered list': { line: 'orderedList(listItem(paragraph))' },
  'To-do list': { line: 'taskList(taskItem)' },
  'Toggle list': { line: 'toggle(toggleSummary toggleContent(paragraph))' },
  Callout: { line: 'callout' },
  Quote: { line: 'blockquote(paragraph)' },
  Table: { line: `table(${cells('tableHeader')} ${cells('tableCell')} ${cells('tableCell')})` },
  Divider: { line: 'horizontalRule paragraph' },
  'Link to page': { opens: 'Link to page' },
  'Toggle heading 1': { line: 'heading' },
  'Toggle heading 2': { line: 'heading' },
  'Toggle heading 3': { line: 'heading' },
  '2 columns': { line: `columnList(${column} ${column})` },
  '3 columns': { line: `columnList(${column} ${column} ${column})` },
  'Table of contents': { line: 'tableOfContents paragraph' },
  Equation: { line: 'mathBlock paragraph' },
  Image: 'a file dialog',
  Code: { line: 'codeBlock' },
  Video: 'a file dialog',
  Audio: 'a file dialog',
  File: 'a file dialog',
  Bookmark: { opens: 'Insert web bookmark' },
  Embed: { opens: 'Insert embed' },
  Database: { opens: 'New database' },
};

const LINES: DocNode = { type: 'doc', content: [paragraph('above'), paragraph(), paragraph('below')] };
const EMPTY_LINE = 'above'.length + 3;

type WithEditor = HTMLElement & {
  editor: { getJSON: () => DocNode; commands: { setContent: (doc: DocNode) => void; focus: (position: number) => void } };
};

/** A click as a hand makes it: the button stays down for a moment. */
async function clickSlowly(page: Page, target: Locator): Promise<void> {
  await target.hover();
  await page.mouse.down();
  await painted(page);
  await page.mouse.up();
}

test('every entry of the "/" menu does its work when it is clicked with the mouse', async ({ page, request }) => {
  test.setTimeout(90_000);
  const { editor, errors } = await openDocPage(page, request, [paragraph('above'), paragraph(), paragraph('below')]);
  const menu = page.getByRole('menu', { name: 'Insert block' });

  const openMenu = async () => {
    await editor.evaluate((el, [doc, line]) => {
      const { editor } = el as WithEditor;
      editor.commands.setContent(doc);
      editor.commands.focus(line);
    }, [LINES, EMPTY_LINE] as const);
    await expect(editor).toBeFocused();
    await page.keyboard.type('/');
  };

  await openMenu();
  // "Page" leaves this page: its own test is below.
  expect((await menu.locator('.slash-item-label').allTextContents()).filter((name) => name !== 'Page')).toEqual(Object.keys(ENTRIES));

  for (const [name, does] of Object.entries(ENTRIES)) {
    await test.step(name, async () => {
      await openMenu();
      const entry = menu.getByRole('menuitem').filter({ has: page.getByText(name, { exact: true }) });
      if (does === 'a file dialog') {
        const chooser = page.waitForEvent('filechooser');
        await clickSlowly(page, entry);
        await chooser;
      } else {
        await clickSlowly(page, entry);
        if ('opens' in does) {
          // With a role of its own, unlike the "New database" button in the sidebar.
          await expect(page.locator(`[role][aria-label="${does.opens}"]`)).toBeVisible();
          await page.reload();
          await expect(editor).toContainText('below');
        } else {
          const shown = async () => outline(await editor.evaluate((el) => (el as WithEditor).editor.getJSON()));
          await expect.poll(shown).toBe(`paragraph("above") ${does.line} paragraph("below")`);
        }
      }
    });
  }
  expect(errors).toEqual([]);
});

test('entries that work on the text of the page are left out while nothing is written, and come back with the first word', async ({ page, request }) => {
  const { editor, errors } = await openDocPage(page, request, [paragraph(), paragraph()]);
  const menu = page.getByRole('menu', { name: 'Insert block' });
  const suggested = () => menu.locator('.slash-section').filter({ hasText: 'Suggested' }).locator('.slash-item-label').allTextContents();
  const WITH_TEXT = ['Improve writing', 'Fix grammar', 'Simplify text'];

  await editor.locator('p').first().click();
  await page.keyboard.type('/');
  await expect.poll(suggested).toEqual(['Ask AI']);
  await page.keyboard.type('grammar'); // what is typed here to find an entry is no text of the page
  await expect(menu).toContainText('No results');
  await page.keyboard.press('Escape');

  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.type('A word');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await expect.poll(suggested).toEqual(['Ask AI', ...WITH_TEXT]);
  await page.keyboard.type('grammar');
  await clickSlowly(page, menu.getByRole('menuitem', { name: 'Fix grammar' }));
  await expect(page.getByRole('dialog', { name: 'Selection AI tools' })).toBeVisible();
  await expect(editor).toHaveText('A word');
  expect(errors).toEqual([]);
});

test('a database is put in with the mouse alone; a click beside its menu closes the menu', async ({ page, request }) => {
  const { user, pageId, editor, errors } = await openDocPage(page, request, [paragraph('above'), paragraph('below')]);
  const kinds = page.getByRole('menu', { name: 'New database' });
  const openKinds = async () => {
    await page.keyboard.type('/data');
    await clickSlowly(page, page.getByRole('menuitem', { name: 'Database' }));
    await expect(kinds).toBeVisible();
  };
  await cursorBehind(editor, 'above');
  await page.keyboard.press('Enter');
  await openKinds();
  await clickSlowly(page, editor.locator('p', { hasText: 'below' }));
  await expect(kinds).toHaveCount(0);

  await cursorBehind(editor, 'above');
  await page.keyboard.press('ArrowDown');
  await openKinds();
  await clickSlowly(page, kinds.getByRole('menuitem', { name: 'Table' }));
  await expect(editor.locator('.db-inline-db-node')).toBeVisible();
  await expectSaved(request, user, pageId, 'paragraph("above") databaseView paragraph paragraph("below")');
  expect(errors).toEqual([]);
});

test('"Page", clicked with the mouse, makes a page below this one, links to it and opens it', async ({ page, request }) => {
  const { user, pageId, editor, errors } = await openDocPage(page, request, [paragraph('above'), paragraph('below')]);
  await cursorBehind(editor, 'above');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/page');
  await clickSlowly(page, page.getByRole('menuitem').filter({ has: page.getByText('Page', { exact: true }) }));
  await expect(page).not.toHaveURL(new RegExp(pageId));
  await expect(page.getByRole('textbox', { name: 'Page title' })).toBeVisible();
  await expectSaved(request, user, pageId, 'paragraph("above") pageLink paragraph paragraph("below")');
  expect(errors).toEqual([]);
});
