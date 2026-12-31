import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { browserWindow, page, show, type FakeNode } from './react-page.ts';

// Icons are written as JSX, which Node does not load.
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/src/icons.tsx') ? { format: 'module', source: 'export const CloseIcon = () => null;', shortCircuit: true } : next(url, context),
});
const { RemoveSortDialog } = await import('../src/databases/RemoveSortDialog.ts');

/** The question, and what has been answered so far. */
async function open(onlyForMe = false) {
  const answers: string[] = [];
  const { input, does, away } = await show(
    createElement(RemoveSortDialog, { onlyForMe, onRemove: async () => void answers.push('remove'), onClose: () => void answers.push('keep') }),
  );
  const backdrop: FakeNode = input();
  const [form] = backdrop.childNodes;
  const [header, , footer] = form.childNodes;
  const [close, keep, remove] = [header.childNodes[1], ...footer.childNodes];
  return {
    answers, backdrop, form, close, keep, remove, away,
    click: (at: FakeNode) => does('click', {}, at),
    press: (at: FakeNode) => does('mousedown', {}, at),
    submit: () => does('submit', {}, form),
    key: (key: string) => act(async () => void browserWindow.dispatchEvent(Object.assign(new Event('keydown'), { key }))),
  };
}

test('"Remove sort" has the keyboard, so that Enter says yes', async () => {
  const { remove, submit, answers, away } = await open();
  assert.ok(page.activeElement === remove);
  assert.equal(remove.attributes.get('type'), 'submit');
  await submit();
  assert.deepEqual(answers, ['remove']);
  await away();
});

test('the question says for whom the sort goes: everybody, or with an unsaved filter or sort only this person', () => {
  const text = (onlyForMe: boolean) =>
    renderToStaticMarkup(createElement(RemoveSortDialog, { onlyForMe, onRemove: async () => {}, onClose: () => {} }));
  assert.match(text(false), /That goes for everyone who uses this view\./);
  assert.match(text(true), /The order changes for everyone\. The sort is removed only for you, until/);
  assert.doesNotMatch(text(true), /everyone who uses this view/);
});

test('"Keep sort", Close, Escape and a click beside the question say no; a click on it and other keys say nothing', async () => {
  const { answers, backdrop, form, close, keep, click, press, key, away } = await open();
  await press(form);
  await press(keep);
  await key('a');
  assert.deepEqual(answers, []);
  await click(keep);
  await click(close);
  await key('Escape');
  await press(backdrop);
  assert.deepEqual(answers, ['keep', 'keep', 'keep', 'keep']);
  await away();
  await key('Escape');
  assert.equal(answers.length, 4, 'the question is gone and takes no keys any more');
});

test('while the sort is being removed there is nothing to choose any more', async () => {
  const { answers, backdrop, close, keep, remove, submit, click, press, key, away } = await open();
  const cannot = () => [close, keep, remove].map((button) => button.attributes.has('disabled'));
  assert.deepEqual(cannot(), [false, false, false]);
  await submit();
  assert.deepEqual(cannot(), [true, true, true]);
  await key('Escape');
  await press(backdrop);
  await click(keep);
  assert.deepEqual(answers, ['remove']);
  await away();
});
