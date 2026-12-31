import { getEventListeners } from 'node:events';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Slice } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import { tablesOwn } from '../src/databases/block-events.ts';

/** As much of an element as is asked for: what is in it, and its first table. */
class Box {
  inside: Box[];
  constructor(...inside: Box[]) {
    this.inside = inside;
  }
  contains(other: Box): boolean {
    return other === this || this.inside.some((box) => box.contains(other));
  }
  querySelector(selector: string): Box | null {
    assert.equal(selector, '.db-inline-view');
    return this.inside[0] ?? null;
  }
}

function drawn() {
  const cell = new Box();
  const table = new Box(cell);
  const block = new Box(table);
  const page = new EventTarget();
  const view = { dragging: null as EditorView['dragging'], dom: { ownerDocument: page } };
  const isOwn = tablesOwn(view as unknown as EditorView, () => block as unknown as HTMLElement);
  let prevented = 0;
  const send = (type: string, target: Box) => isOwn({ type, target, preventDefault: () => (prevented += 1) } as unknown as Event);
  return { cell, table, block, page, view, send, prevented: () => prevented };
}

const KEYS = ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'paste', 'cut', 'copy', 'compositionstart', 'compositionupdate', 'compositionend'];
const POINTER = ['mousedown', 'touchstart', 'touchmove', 'contextmenu'];
const DROPS = ['dragover', 'dragenter', 'drop', 'dragend'];

test('what happens in the table is its own, but for something of the page that is dragged over it', () => {
  const { cell, send } = drawn();
  for (const type of [...KEYS, ...POINTER]) assert.equal(send(type, cell), true, type);
  for (const type of DROPS) assert.equal(send(type, cell), false, type);
});

test('the frame is the page\'s to click and to drag, and no place to type', () => {
  const { table, block, view, send, prevented } = drawn();
  for (const target of [table, block]) {
    for (const type of [...POINTER, ...DROPS, 'mousedown', 'dragstart']) assert.equal(send(type, target), false, type);
    for (const type of KEYS) assert.equal(send(type, target), true, type);
  }
  assert.ok(view.dragging === null);
  assert.equal(prevented(), 0);
});

test('a block that has not drawn its table yet is all frame', () => {
  const block = new Box();
  const isOwn = tablesOwn({} as EditorView, () => block as unknown as HTMLElement);
  assert.equal(isOwn({ type: 'mousedown', target: block } as unknown as Event), false);
});

for (const press of ['mousedown', 'touchstart']) {
  test(`${press} on a row, and it is dragged: the page has nothing to put anywhere`, () => {
    const { cell, view, send, prevented } = drawn();
    send(press, cell);
    assert.equal(send('dragstart', cell), true);
    assert.ok(view.dragging!.slice === Slice.empty);
    assert.equal(view.dragging!.move, false);
    assert.equal(prevented(), 0);
  });

  test(`${press} on something in the table that cannot be dragged: the block is not dragged instead`, () => {
    const { cell, block, view, send, prevented } = drawn();
    send(press, cell);
    assert.equal(send('dragstart', block), true);
    assert.equal(prevented(), 1);
    assert.ok(view.dragging === null);
    send(press, block);
    assert.equal(send('dragstart', block), false, 'the next time at the frame');
    assert.equal(prevented(), 1);
  });
}

test('the drag is forgotten with the drop, once the page has dealt with that', async () => {
  const { cell, page, view, send } = drawn();
  send('mousedown', cell);
  send('dragstart', cell);
  page.dispatchEvent(new Event('drop'));
  assert.ok(view.dragging !== null, 'the page still has to see it');
  await new Promise((later) => setTimeout(later));
  assert.ok(view.dragging === null);
});

test('the drag is forgotten when the mouse moves again, and only this one', () => {
  const { cell, page, view, send } = drawn();
  send('mousedown', cell);
  send('dragstart', cell);
  page.dispatchEvent(new Event('pointermove'));
  assert.ok(view.dragging === null);

  send('dragstart', cell);
  const block = { slice: Slice.empty, move: true };
  view.dragging = block;
  page.dispatchEvent(new Event('pointermove'));
  assert.ok(view.dragging === block, 'a drag of the page itself');
  for (const type of ['drop', 'pointermove']) assert.equal(getEventListeners(page, type).length, 0, `nobody listens for ${type} any more`);
});
