import { expect, test } from './fixtures.ts';
import { expectSaved, openDocPage, paragraph, pickSlashItem, text } from './editor-helpers.ts';

// The commands that turn the line with the cursor into another block. They used to count from inside the line to past its
// end: "Position 3 out of range" on the last line of a page, and one line further down an empty line above the new block
// with the cursor still in it.

const bullets = (...lines: string[]) => ({ type: 'bulletList', content: lines.map((l) => ({ type: 'listItem', content: [paragraph(l)] })) });

test('To-do list on an empty page: what is typed next is the to-do, Enter adds one, Enter on an empty one ends the list', async ({ page, request }) => {
  const { user, pageId, editor, errors } = await openDocPage(page, request);
  await editor.click();
  await pickSlashItem(page, 'to-do', 'To-do list');
  await page.keyboard.type('buy milk');
  await page.keyboard.press('Enter');
  await page.keyboard.type('buy bread');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('done');
  await expect(editor.getByRole('checkbox')).toHaveCount(2);
  await expectSaved(request, user, pageId, 'taskList(taskItem("buy milk") taskItem("buy bread")) paragraph("done")');
  expect(errors).toEqual([]);
});

test('the "To-do list" chip of an empty page makes a to-do and puts the cursor in it', async ({ page, request }) => {
  const { user, pageId, editor, errors } = await openDocPage(page, request);
  await page.locator('.empty-chips').getByRole('button', { name: 'To-do list' }).click();
  await expect(editor).toBeFocused();
  await page.keyboard.type('buy milk');
  await expectSaved(request, user, pageId, 'taskList(taskItem("buy milk"))');
  expect(errors).toEqual([]);
});

for (const [where, below] of [['the last line', []], ['a line in the middle', [paragraph('below')]]] as const) {
  test(`To-do list, Toggle list and columns on ${where}: the line is replaced and the cursor is in the new block`, async ({ page, request }) => {
    const tail = below.length ? ' paragraph("below")' : '';
    for (const [query, name, block] of [
      ['to-do', 'To-do list', 'taskList(taskItem("typed"))'],
      ['toggle', 'Toggle list', 'toggle(toggleSummary("typed") toggleContent(paragraph))'],
      ['columns', '2 columns', 'columnList(column(paragraph("typed")) column(paragraph))'],
      ['columns', '3 columns', 'columnList(column(paragraph("typed")) column(paragraph) column(paragraph))'],
    ] as const) {
      const context = await page.context().browser()!.newContext();
      const tab = await context.newPage();
      const { user, pageId, editor, errors } = await openDocPage(tab, request, [paragraph('above'), paragraph(), ...below]);
      await editor.locator('p').nth(1).click();
      await pickSlashItem(tab, query, name);
      await tab.keyboard.type('typed');
      await expectSaved(request, user, pageId, `paragraph("above") ${block}${tail}`);
      expect(errors, name).toEqual([]);
      await context.close();
    }
  });
}

test('To-do list and Toggle list keep the text of the line, and lift it out of a bullet', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, [paragraph('buy milk'), bullets('one', 'two', 'three')]);
  await editor.getByText('buy milk').click();
  await page.keyboard.press('Home');
  await pickSlashItem(page, 'toggle', 'Toggle list');
  await page.keyboard.type('please ');
  await editor.getByText('two', { exact: true }).click();
  await page.keyboard.press('Home');
  await pickSlashItem(page, 'to-do', 'To-do list');
  await page.keyboard.type('do ');
  await expectSaved(
    request,
    user,
    pageId,
    'toggle(toggleSummary("please buy milk") toggleContent(paragraph)) bulletList(listItem(paragraph("one"))) taskList(taskItem("do two")) bulletList(listItem(paragraph("three")))',
  );
});

test('"Turn into" makes a to-do of a heading', async ({ page, request }) => {
  const heading = { type: 'heading', attrs: { level: 2 }, content: [text('buy milk')] };
  const { user, pageId, editor } = await openDocPage(page, request, [heading, paragraph('below')]);
  // Not Shift+End: that selects to the end of the page on a Mac, and every selected line becomes a to-do.
  await editor.getByText('buy milk').click({ clickCount: 3 });
  await page.getByRole('toolbar', { name: 'Text formatting' }).locator('button[aria-haspopup="menu"]').first().click();
  await page.getByRole('menuitem', { name: 'To-do list' }).click();
  await expectSaved(request, user, pageId, 'taskList(taskItem("buy milk")) paragraph("below")');
});

test('a toggle: Enter in the title goes inside, the arrow folds the inside and never the title, the title is ordinary text', async ({ page, request }) => {
  const { user, pageId, editor, errors } = await openDocPage(page, request);
  await editor.click();
  await pickSlashItem(page, 'toggle', 'Toggle list');
  await page.keyboard.type('Packing');
  await page.keyboard.press('Enter');
  await page.keyboard.type('socks');
  await expectSaved(request, user, pageId, 'toggle(toggleSummary("Packing") toggleContent(paragraph("socks")))');

  await editor.getByRole('button', { name: 'Collapse toggle' }).click();
  await expect(editor.getByText('socks')).toBeHidden();
  await expect(editor.getByText('Packing')).toBeVisible();
  // The cursor was in the part that is now hidden: it is at the end of the title, so nothing is typed out of sight.
  await page.keyboard.type(' list');
  await expect(editor.getByText('Packing list')).toBeVisible();

  // Clicking the title is for typing in it; it does not open the toggle.
  await editor.getByText('Packing list').click();
  await expect(editor.getByText('socks')).toBeHidden();
  const expand = editor.getByRole('button', { name: 'Expand toggle' });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expand.press('Enter');
  await expect(editor.getByText('socks')).toBeVisible();
  await expectSaved(request, user, pageId, 'toggle(toggleSummary("Packing list") toggleContent(paragraph("socks")))');
  expect(errors).toEqual([]);
});
