import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Editor } from '@tiptap/core';
import { createElement } from 'react';
import { show } from './react-page.ts';
import { clearOf, isUnder, useQuestionBelowBar } from '../src/question-in-view.ts';

test('the editor keeps the caret clear of what covers the top at that moment, and its usual distance from every edge', () => {
  let covered = 0;
  const { scrollThreshold, scrollMargin } = clearOf(() => covered);
  assert.deepEqual({ ...scrollThreshold }, { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual({ ...scrollMargin }, { top: 5, right: 5, bottom: 5, left: 5 });
  covered = 120;
  assert.deepEqual([scrollThreshold.top, scrollMargin.top, scrollThreshold.bottom, scrollMargin.bottom], [120, 125, 0, 5]);
});

test('a line is under the question when any of it is, and not when it is below it or scrolled out of the window', () => {
  assert.equal(isUnder({ top: 60, bottom: 80 }, 120), true);
  assert.equal(isUnder({ top: 119, bottom: 139 }, 120), true);
  assert.equal(isUnder({ top: 120, bottom: 140 }, 120), false);
  assert.equal(isUnder({ top: -10, bottom: 1 }, 120), true);
  assert.equal(isUnder({ top: -20, bottom: 0 }, 120), false);
});

/** A page with a bar of 48 pixels, the question and a caret at `line`. `resize`: something has another size now. */
async function publicPage(line: { top: number; bottom: number }) {
  const page = { bar: 48, question: 72, scrolls: 0, watched: [] as unknown[], resize: () => {} };
  const style = { top: '' };
  const bar = { current: { getBoundingClientRect: () => ({ height: page.bar }) } as HTMLElement };
  const question = { current: { style, getBoundingClientRect: () => ({ bottom: parseFloat(style.top) + page.question }) } as unknown as HTMLElement };
  const editor = {
    state: { selection: { head: 7 } },
    view: { coordsAtPos: (at: number) => (assert.equal(at, 7), line) },
    commands: { scrollIntoView: () => (page.scrolls += 1) },
  } as unknown as Editor;
  globalThis.ResizeObserver = class {
    constructor(changed: ResizeObserverCallback) {
      page.resize = () => changed([], this);
    }
    observe = (el: Element) => void page.watched.push(el);
    unobserve = () => {};
    disconnect = () => void (page.watched = []);
  };
  const Page = ({ shown, ready = true }: { shown: boolean; ready?: boolean }) => {
    useQuestionBelowBar(ready ? editor : null, bar, question, shown);
    return null;
  };
  const drawn = await show(createElement(Page, { shown: false }));
  return { page, style, bar, question, draw: (props: { shown: boolean; ready?: boolean }) => drawn.draw(createElement(Page, props)), away: drawn.away };
}

test('the question stands right below the bar, also when the bar becomes higher; without a question nothing is watched', async () => {
  const { page, style, bar, question, draw, away } = await publicPage({ top: 400, bottom: 420 });
  assert.equal(page.watched.length, 0);
  await draw({ shown: true, ready: false });
  assert.equal(page.watched.length, 0, 'no editor yet');
  await draw({ shown: true });
  assert.ok(page.watched.length === 2 && page.watched[0] === bar.current && page.watched[1] === question.current);
  page.resize();
  assert.equal(style.top, '48px');
  page.bar = 69.5;
  page.resize();
  assert.equal(style.top, '69.5px');
  assert.equal(page.scrolls, 0, 'the line is free');
  await draw({ shown: false });
  assert.equal(page.watched.length, 0);
  await draw({ shown: true });
  await away();
  assert.equal(page.watched.length, 0);
});

test('a line that the question comes to lie on is scrolled free, also when only the question has grown', async () => {
  const { page, draw } = await publicPage({ top: 125, bottom: 145 });
  await draw({ shown: true });
  page.resize(); // down to 120
  assert.equal(page.scrolls, 0);
  page.question = 90;
  page.resize(); // down to 138
  assert.equal(page.scrolls, 1);
});
