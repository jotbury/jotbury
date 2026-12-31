import { expect, test } from './fixtures.ts';
import { expectSaved, openDocPage, paragraph, pickSlashItem, text } from './editor-helpers.ts';

// "/" typed in front of text that is already on the line: picking an item may take away only the "/" and what was typed
// after it. The menu used to take the whole line, so the rest of the line was deleted.

const LINES = [paragraph('above'), paragraph('buy milk'), paragraph('below')];

for (const [query, name, line] of [
  ['text', 'Text', 'paragraph("buy milk")'],
  ['heading', 'Heading 2', 'heading("buy milk")'],
  ['bullet', 'Bulleted list', 'bulletList(listItem(paragraph("buy milk")))'],
  ['quote', 'Quote', 'blockquote(paragraph("buy milk"))'],
  ['callout', 'Callout', 'callout("buy milk")'],
  ['code', 'Code', 'codeBlock("buy milk")'],
] as const) {
  test(`"/" in front of text, then ${name}: the text stays`, async ({ page, request }) => {
    const { user, pageId, editor, errors } = await openDocPage(page, request, LINES);
    await editor.getByText('buy milk').click();
    await page.keyboard.press('Home');
    await pickSlashItem(page, query, name);
    await expect(editor.getByText('buy milk')).toBeVisible();
    // The cursor is where it was: in front of the text.
    await page.keyboard.type('now ');
    await expectSaved(request, user, pageId, `paragraph("above") ${line.replace('buy', 'now buy')} paragraph("below")`);
    expect(errors).toEqual([]);
  });
}

test('"/" in front of text, then Divider: the text goes on below the line', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, LINES);
  await editor.getByText('buy milk').click();
  await page.keyboard.press('Home');
  await pickSlashItem(page, 'divider', 'Divider');
  await expect(editor.locator('hr')).toHaveCount(1);
  await expect(editor.getByText('buy milk')).toBeVisible();
  await expectSaved(request, user, pageId, 'paragraph("above") horizontalRule paragraph("buy milk") paragraph("below")');
});

test('"/" after an element that is not text: the element stays too', async ({ page, request }) => {
  const line = { type: 'paragraph', content: [{ type: 'hardBreak' }, text('buy milk')] };
  const { user, pageId, editor } = await openDocPage(page, request, [line, paragraph('below')]);
  await editor.getByText('buy milk').click({ position: { x: 5, y: 35 } });
  await page.keyboard.press('Home');
  await pickSlashItem(page, 'text', 'Text');
  await page.keyboard.type('now ');
  await expectSaved(request, user, pageId, 'paragraph(hardBreak "now buy milk") paragraph("below")');
});

test('"/" in front of text, then Link to page: the link stands above the text', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, LINES);
  await editor.getByText('buy milk').click();
  await page.keyboard.press('Home');
  await pickSlashItem(page, 'link to page', 'Link to page');
  await page.locator('.page-picker-item').first().click();
  await expect(editor.getByText('buy milk')).toBeVisible();
  await expectSaved(request, user, pageId, 'paragraph("above") pageLink paragraph("buy milk") paragraph("below")');
});

test('"/" in front of text, then Page: the new page opens and its link stands above the text', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, LINES);
  await editor.getByText('buy milk').click();
  await page.keyboard.press('Home');
  await pickSlashItem(page, 'page', 'Page');
  await expect(page).not.toHaveURL(new RegExp(pageId));
  await expectSaved(request, user, pageId, 'paragraph("above") pageLink paragraph("buy milk") paragraph("below")');
});
