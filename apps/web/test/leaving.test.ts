import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement } from 'react';
import { browserWindow, closeTab, show, turnTab } from './react-page.ts';
import { openAddress, useAskBeforeLeaving, useSaveBeforeLeaving, useSendAndAskBeforeLeaving } from '../src/leaving.ts';

/** A field that saves its text when the person leaves; `saved` is what was saved, in that order. */
async function field(text: string) {
  const saved: string[] = [];
  const Field = ({ text }: { text: string }) => {
    useSaveBeforeLeaving(() => void saved.push(text));
    return null;
  };
  const shown = await show(createElement(Field, { text }));
  return { saved, type: (next: string) => shown.draw(createElement(Field, { text: next })), away: shown.away };
}

afterEach(() => turnTab('visible'));

test('closing or refreshing the tab saves what is typed by then, not what was there when the field appeared', async () => {
  const { saved, type } = await field('Pla');
  await type('Plan');
  assert.deepEqual(saved, [], 'typing alone saves nothing');
  await closeTab();
  assert.deepEqual(saved, ['Plan']);
});

test('a tab that is no longer on the screen may never come back: it is saved then, and not again when it does', async () => {
  const { saved } = await field('Plan');
  await turnTab('hidden');
  assert.deepEqual(saved, ['Plan']);
  await turnTab('visible');
  assert.deepEqual(saved, ['Plan']);
});

test('a field that makes way for another saves its last text once, and has nothing to do with the tab after that', async () => {
  const { saved, type, away } = await field('Pla');
  await type('Plan');
  await away();
  assert.deepEqual(saved, ['Plan']);
  await closeTab();
  await turnTab('hidden');
  assert.deepEqual(saved, ['Plan']);
});

/** Whether the browser asks before the page is left: newer ones look at `defaultPrevented`, older ones at `returnValue`. */
function asks(): { newer: boolean; older: unknown } {
  const event = new Event('beforeunload', { cancelable: true });
  // A value of its own, as in a browser. The one that node's events have is another way to say `defaultPrevented`.
  Object.defineProperty(event, 'returnValue', { value: undefined, writable: true });
  browserWindow.dispatchEvent(event);
  return { newer: event.defaultPrevented, older: event.returnValue };
}

test('the browser asks before the page is left as long as something is not saved, and not before, after or on another page', async () => {
  const Page = ({ unsaved }: { unsaved: boolean }) => {
    useAskBeforeLeaving(unsaved);
    return null;
  };
  const no = { newer: false, older: undefined };
  const yes = { newer: true, older: true };
  const { draw, away } = await show(createElement(Page, { unsaved: false }));
  assert.deepEqual(asks(), no);
  await draw(createElement(Page, { unsaved: true }));
  assert.deepEqual(asks(), yes);
  await draw(createElement(Page, { unsaved: false }));
  assert.deepEqual(asks(), no);
  await draw(createElement(Page, { unsaved: true }));
  await away();
  assert.deepEqual(asks(), no);
});

test('what is not stored yet is sent when the page is left, and only then the browser asks', async () => {
  const sent: string[] = [];
  const Page = ({ words }: { words: string }) => {
    useSendAndAskBeforeLeaving(() => words !== '' && sent.push(words) > 0);
    return null;
  };
  const { draw, away } = await show(createElement(Page, { words: '' }));
  assert.equal(asks().newer, false);
  await draw(createElement(Page, { words: 'Plan' }));
  assert.deepEqual(sent, [], 'not before');
  assert.deepEqual([asks(), sent], [{ newer: true, older: true }, ['Plan']]);
  await away();
  assert.deepEqual([asks().newer, sent], [false, ['Plan']]);
});

test('Jotbury opens another address: what is open is stored first', async (t) => {
  const done: string[] = [];
  let stored = () => {};
  const Page = () => {
    useSaveBeforeLeaving(() => new Promise<void>((resolve) => (stored = resolve)).then(() => void done.push('stored')));
    return null;
  };
  const { away } = await show(createElement(Page));
  const window = browserWindow as unknown as { location?: unknown };
  t.after(() => delete window.location);
  window.location = { assign: (url: string) => done.push(url) };
  openAddress('/?page=1');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(done, []);
  stored();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(done, ['stored', '/?page=1']);
  await away();
});
