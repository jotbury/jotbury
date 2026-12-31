import { expect, test } from './fixtures.ts';
import { cursorBehind, expectAccepted, expectSaved, openDocPage, paragraph, text, type DocNode } from './editor-helpers.ts';

// A callout that comes with blocks inside, as the Notion import wrote every one until 2026-12-22 and as a program can send
// it: the live editor left it out of the page, and the page was saved without its words. The rules are tested in
// apps/api/test/callout-lines.test.ts.

const callout = (...blocks: DocNode[]): DocNode => ({ type: 'callout', attrs: { icon: '💡', color: null }, content: blocks });
const bullet = (value: string): DocNode => ({ type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(value)] }] });

test('a callout that was sent with blocks inside keeps its words when the page is opened, edited and opened again', async ({ page, request }) => {
  const opened = await openDocPage(page, request, [
    paragraph('above'),
    callout(paragraph('first line'), paragraph('second line'), bullet('a bullet'), paragraph('last line')),
    { type: 'toggle', attrs: { open: true }, content: [{ type: 'toggleSummary', content: [text('title')] }, { type: 'toggleContent', content: [callout(paragraph('in a toggle'))] }] },
    paragraph('below'),
  ]);
  const { user, pageId, editor, errors } = opened;
  await expect(editor.locator('.callout')).toHaveCount(2);
  await expect(editor.getByText('first line')).toBeVisible();
  await cursorBehind(editor, 'below');
  await page.keyboard.type(' typed');
  const saved =
    'paragraph("above") callout("first line" hardBreak "second line") bulletList(listItem(paragraph("a bullet"))) paragraph("last line") ' +
    'toggle(toggleSummary("title") toggleContent(callout("in a toggle"))) paragraph("below typed")';
  await expectSaved(request, user, pageId, saved);
  await page.reload();
  for (const words of ['second line', 'a bullet', 'last line', 'in a toggle', 'below typed']) await expect(editor.getByText(words)).toBeVisible();
  await expectAccepted(request, opened);
  await expectSaved(request, user, pageId, saved);
  expect(errors).toEqual([]);
});
