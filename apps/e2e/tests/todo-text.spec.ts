import { expect, test } from './fixtures.ts';
import { expectSaved, openDocPage, paragraph, savedDoc, text, type DocNode } from './editor-helpers.ts';

// The text of a to-do used to stand inside the <label> of its box: a click on the text ticked the box and moved the
// keyboard to it, so what was typed next was lost.

const todo = (value: string, checked = false): DocNode => ({ type: 'taskItem', attrs: { checked }, ...(value ? { content: [text(value)] } : {}) });
const list: DocNode[] = [{ type: 'taskList', content: [todo('buy milk'), todo('buy bread', true), todo('')] }, paragraph('below')];
const ticks = (doc: DocNode | null) => doc?.content?.[0].content?.map((item) => item.attrs?.checked === true);

test('a click on the text of a to-do is for typing: the box stays as it is', async ({ page, request }) => {
  const { user, pageId, editor, errors } = await openDocPage(page, request, list, { live: false });
  const milk = editor.getByRole('checkbox', { name: 'buy milk' });
  await editor.getByText('buy milk').click();
  await expect(editor).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.type(' today');
  await expect(milk).not.toBeChecked();
  await expect(editor.getByRole('checkbox', { name: 'buy milk today' })).toBeVisible();

  // The same on a ticked one, and beside its text at the far end of the row.
  const bread = editor.getByRole('checkbox', { name: 'buy bread' });
  const row = (await editor.locator('.task-item').nth(1).boundingBox())!;
  await page.mouse.click(row.x + row.width - 10, row.y + row.height / 2);
  await page.keyboard.type(' too');
  await expect(bread).toBeChecked();
  await expectSaved(request, user, pageId, 'taskList(taskItem("buy milk today") taskItem("buy bread too") taskItem) paragraph("below")');
  expect(ticks(await savedDoc(request, user, pageId))).toEqual([false, true, false]);
  expect(errors).toEqual([]);
});

test('the box ticks with the mouse and with the keyboard, and is named by the text', async ({ page, request }) => {
  const { user, pageId, editor } = await openDocPage(page, request, list, { live: false });
  const milk = editor.getByRole('checkbox', { name: 'buy milk', exact: true });
  await milk.click();
  await expect(milk).toBeChecked();
  await expect(editor.locator('.task-item').first()).toHaveAttribute('data-checked', 'true');
  await expect.poll(async () => ticks(await savedDoc(request, user, pageId))).toEqual([true, true, false]);

  // Space ticks the box that has the keyboard, and the box keeps it.
  const bread = editor.getByRole('checkbox', { name: 'buy bread', exact: true });
  await bread.focus();
  await page.keyboard.press('Space');
  await expect(bread).not.toBeChecked();
  await expect(bread).toBeFocused();
  await page.keyboard.press('Space');
  await expect(bread).toBeChecked();

  // An empty to-do has no text to be named by.
  await editor.getByRole('checkbox', { name: 'To-do', exact: true }).check();
  await expect.poll(async () => ticks(await savedDoc(request, user, pageId))).toEqual([true, true, true]);
  await expectSaved(request, user, pageId, 'taskList(taskItem("buy milk") taskItem("buy bread") taskItem) paragraph("below")');
});
