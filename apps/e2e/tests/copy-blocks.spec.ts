import { expect, test } from './fixtures.ts';
import { cursorBehind, expectAccepted, openDocPage, paragraph, savedDoc, text, type DocNode } from './editor-helpers.ts';

// Cut and paste inside Jotbury. What the editor puts on the clipboard for a to-do had no text in it, and it did not know its
// own callouts and closed toggles again: a list of to-dos that was cut and pasted came back as empty bullets.

const line = (type: string, value: string, attrs?: Record<string, unknown>): DocNode => ({ type, ...(attrs ? { attrs } : {}), content: [text(value)] });

const BLOCKS: DocNode[] = [
  {
    type: 'taskList',
    content: [
      line('taskItem', 'buy milk', { checked: true, indent: 0 }),
      line('taskItem', 'and bread', { checked: false, indent: 1 }),
      { type: 'taskItem', attrs: { checked: false, indent: 0 } },
    ],
  },
  line('callout', 'mind the step', { icon: '🔥', color: null, blockColor: { background: 'red' } }),
  { type: 'toggle', attrs: { open: false }, content: [line('toggleSummary', 'Packing'), { type: 'toggleContent', content: [paragraph('socks')] }] },
  {
    type: 'paragraph',
    content: [
      { type: 'mention', attrs: { kind: 'user', id: '00000000-0000-4000-8000-000000000000', label: 'Piet Colleague' } },
      text(' and '),
      { type: 'mention', attrs: { kind: 'date', id: '2026-12-22', label: '22 December 2026' } },
    ],
  },
  paragraph('the end'),
];

for (const live of [true, false]) test(`to-dos, callouts, closed toggles and mentions that are cut and pasted come back as they were, ${live ? 'edited live' : 'saved over REST'}`, async ({ page, request }) => {
  const opened = await openDocPage(page, request, BLOCKS, { live });
  const { user, pageId, editor, errors } = opened;
  await expect(editor.getByText('the end')).toBeVisible();
  const before = await savedDoc(request, user, pageId);
  await cursorBehind(editor, 'the end');
  await expect(editor).toBeFocused();
  const left = await editor.evaluate((el) => {
    const { editor: tiptap } = el as unknown as { editor: { commands: { selectAll: () => void }; getText: () => string } };
    tiptap.commands.selectAll();
    const clipboardData = new DataTransfer();
    const send = (type: string) => el.dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }));
    send('cut');
    const rest = tiptap.getText();
    send('paste');
    return rest;
  });
  expect(left).toBe('');
  await expect(editor.getByText('the end')).toBeVisible();
  await page.keyboard.type('.');
  await expect.poll(async () => JSON.stringify(await savedDoc(request, user, pageId)), { timeout: 10_000 }).toContain('the end.');
  expect(JSON.parse(JSON.stringify(await savedDoc(request, user, pageId)).replace('the end.', 'the end'))).toEqual(before);
  if (live) await expectAccepted(request, opened);
  expect(errors).toEqual([]);
});
