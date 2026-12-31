import assert from 'node:assert/strict';
import { test } from 'node:test';
import Collaboration from '@tiptap/extension-collaboration';
import type { Node as PmNode } from '@tiptap/pm/model';
import { liftListItem } from '@tiptap/pm/schema-list';
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { keepPlaces, KeepPlaces } from '../src/editor/collab/keep-place.ts';
import { turnSelectionInto } from '../src/extensions/turn-into.ts';
import { end, n, p, people, schema } from './live-people.ts';

// Two or more people in one list, and one of them takes an item out of it with the editor's own commands.

const LISTS: Record<string, { list: (items: string[]) => PmNode; out: (state: EditorState) => Transaction; made: string }> = {
  bullets: { list: (items) => n.bulletList.create(null, items.map((item) => n.listItem.create(null, p(item)))), out: lift, made: 'paragraph' },
  numbers: { list: (items) => n.orderedList.create(null, items.map((item) => n.listItem.create(null, p(item)))), out: lift, made: 'paragraph' },
  'to-dos': { list: (items) => n.taskList.create(null, items.map((item) => n.taskItem.create(null, schema.text(item)))), out: (state) => turn(state, 'h2'), made: 'heading' },
};
function lift(state: EditorState): Transaction {
  let lifted: Transaction | null = null;
  liftListItem(n.listItem)(state, (tr) => (lifted = tr));
  assert.ok(lifted, 'the item was taken out');
  return lifted;
}
function turn(state: EditorState, id: string): Transaction {
  const { tr } = state;
  turnSelectionInto(tr, id, { list: () => assert.fail('not a list'), quote: () => assert.fail('not a quote') });
  return tr;
}

const names = (size: number) => Array.from({ length: size }, (_, i) => `item ${i + 1}`);
/** The page after `out` was taken out of `items`. */
const split = (items: string[], out: number, made: string) =>
  [out > 1 ? `[${items.slice(0, out - 1).join(' | ')}]` : '', `${made} item ${out}`, out < items.length ? `[${items.slice(out).join(' | ')}]` : '', 'paragraph end'].filter(Boolean).join('  ');

for (const [kind, { list, out: takeOut, made }] of Object.entries(LISTS)) {
  test(`${kind}: whoever writes in another item while one is taken out loses no letter and keeps the cursor, wherever they are`, () => {
    for (const size of [3, 6, 7]) {
      for (let out = 1; out <= size; out++) {
        for (let at = 1; at <= size; at++) {
          if (at === out) continue;
          const label = `item ${out} of ${size} taken out, somebody in item ${at}`;
          const { all: [ann, ben], sync } = people(2, [list(names(size)), end()]);
          ben.goTo(`item ${at}`);
          sync();
          ann.edit(`item ${out}`, takeOut);
          for (const letter of ' typed meanwhile') ben.type(letter);
          const typed = names(size).map((item, i) => (i + 1 === at ? `${item} typed meanwhile` : item));
          assert.equal(sync(), split(typed, out, made), label);
          assert.equal(ben.cursor, `item ${at} typed meanwhile|`, `${label}: the cursor`);
          ben.type(', and after');
          const all = typed.map((item, i) => (i + 1 === at ? `${item}, and after` : item));
          assert.equal(sync(), split(all, out, made), label);
          ann.undo.undo();
          assert.equal(sync(), `[${all.join(' | ')}]  paragraph end`, `${label}: undone`);
          assert.equal(ben.cursor, `item ${at} typed meanwhile, and after|`, `${label}: the cursor after the undo`);
          ann.undo.redo();
          assert.equal(sync(), split(all, out, made), `${label}: and redone`);
          assert.equal(ben.cursor, `item ${at} typed meanwhile, and after|`, `${label}: the cursor after the redo`);
        }
      }
    }
  });

  test(`${kind}: alone, the live document is written as it always was, to the byte`, () => {
    for (const size of [3, 6, 7]) {
      for (let out = 1; out <= size; out++) {
        const written = [false, true].map((asBefore) => {
          const { all: [ann] } = people(1, [list(names(size)), end()], asBefore);
          ann.goTo(`item ${out}`);
          const states = [];
          ann.edit(`item ${out}`, takeOut);
          states.push(Y.encodeStateAsUpdate(ann.doc));
          ann.undo.undo();
          states.push(Y.encodeStateAsUpdate(ann.doc));
          ann.undo.redo();
          return [...states, Y.encodeStateAsUpdate(ann.doc)];
        });
        assert.deepEqual(written[0], written[1], `item ${out} of ${size}`);
      }
    }
  });
}

/** Takes `out` out of `blocks` with others at `at`, all typing meanwhile: the page then, and how many kept their cursor. */
function together(blocks: PmNode[], out: string, takeOut: (state: EditorState) => Transaction, at: string[], asBefore = false) {
  const { all: [ann, ...others], sync } = people(at.length + 1, blocks, asBefore);
  others.forEach((other, i) => other.goTo(at[i]));
  sync();
  ann.edit(out, takeOut);
  others.forEach((other) => other.type('+'));
  return { page: sync(), cursors: others.map((other) => other.cursor), ann };
}
const { list: bullets } = LISTS.bullets;

test('with others in both halves, the half with more of them is kept', () => {
  assert.deepEqual(together([bullets(names(5)), end()], 'item 2', lift, ['item 1', 'item 3', 'item 4']).cursors, ['|end', 'item 3+|', 'item 4+|']);
  assert.deepEqual(together([bullets(names(5)), end()], 'item 4', lift, ['item 1', 'item 3', 'item 5']).cursors, ['item 1+|', 'item 3+|', '|item 4']);
});

test('with as many others in one half as in the other, or in the item itself, the change is written as it always was', () => {
  for (const at of [['item 1', 'item 3'], ['item 2'], ['end'], []]) {
    const written = [false, true].map((asBefore) => Y.encodeStateAsUpdate(together([bullets(names(3)), end()], 'item 2', lift, at, asBefore).ann.doc));
    assert.deepEqual(written[0], written[1], at.join());
  }
});

test('several items taken out at once, as another kind of list', () => {
  const numbered = (state: EditorState) => {
    const list = state.doc.child(0);
    const parts = [n.bulletList.create(null, list.child(0)), n.orderedList.create(null, [list.child(1), list.child(2)]), n.bulletList.create(null, list.child(3))];
    return state.tr.replaceWith(0, list.nodeSize, parts);
  };
  const { page: now, cursors } = together([bullets(names(4)), end()], 'item 2', numbered, ['item 4']);
  assert.equal(now, '[item 1]  [item 2 | item 3]  [item 4+]  paragraph end');
  assert.deepEqual(cursors, ['item 4+|']);
});

test('a list inside a toggle and a quote, and a quote itself', () => {
  const inQuote = (...blocks: PmNode[]) => n.blockquote.create(null, blocks);
  const toggle = n.toggle.create(null, [n.toggleSummary.create(null, schema.text('the title')), n.toggleContent.create(null, [end(), inQuote(bullets(names(3)))])]);
  const inToggle = together([toggle, end()], 'item 2', lift, ['item 3']);
  assert.deepEqual(inToggle.cursors, ['item 3+|']);
  assert.equal(inToggle.page, '[the title | enditem 1item 2item 3+]  paragraph end');
  const out = (state: EditorState) => state.tr.lift(state.selection.$from.blockRange()!, 0);
  const quote = together([inQuote(...names(3).map((name) => p(name)[0])), end()], 'item 2', out, ['item 3']);
  assert.deepEqual(quote.cursors, ['item 3+|']);
  assert.equal(quote.page, '[item 1]  paragraph item 2  [item 3+]  paragraph end');
});

test('items that read the same: the one that somebody is in is kept, not another one', () => {
  for (const [size, out, at] of [[3, 2, 3], [3, 2, 1], [4, 2, 3], [4, 2, 1], [4, 3, 1], [4, 3, 4]]) {
    const { all: [ann, ben], sync } = people(2, [n.taskList.create(null, Array.from({ length: size }, (_, i) => n.taskItem.create(null, i + 1 === out ? schema.text('this one') : null))), end()]);
    let pos = 2;
    ben.state.doc.child(0).forEach((_item, offset, i) => void (i === at - 1 && (pos = offset + 2)));
    ben.goTo(pos);
    sync();
    ann.edit('this one', (state) => turn(state, 'h2'));
    ben.type('here');
    const rows = Array.from({ length: size }, (_, i) => (i + 1 === at ? 'here' : ''));
    assert.equal(sync(), `[${rows.slice(0, out - 1).join(' | ')}]  heading this one  [${rows.slice(out).join(' | ')}]  paragraph end`, `${out} of ${size} out, somebody in ${at}`);
  }
});

test('the cursor of the one who changes the list does not count', () => {
  const { all: [ann, ben], sync } = people(2, [bullets(names(3)), end()]);
  ann.goTo('item 1');
  ben.goTo('item 3');
  sync();
  const list = ann.state.doc.child(0);
  ann.dispatch(ann.state.tr.replaceWith(0, list.nodeSize, [bullets(['item 1']), end(), bullets(['item 3'])]));
  ben.type('+');
  assert.equal(sync(), '[item 1]  paragraph end  [item 3+]  paragraph end');
});

test('a split reaches the others as one change, and is one step of the undo, or none when it is not to be undone', () => {
  for (const at of ['item 1', 'item 3']) {
    for (const addToHistory of [true, false]) {
      const { all: [ann, ben], sync } = people(2, [bullets(names(3)), end()]);
      ben.goTo(at);
      sync();
      let changes = 0;
      ann.doc.on('update', () => changes++);
      ann.edit('item 2', (state) => lift(state).setMeta('addToHistory', addToHistory));
      assert.equal(changes, 1, `${at}: changes`);
      assert.equal(ann.undo.undoStack.length, addToHistory ? 1 : 0, `${at}: steps`);
    }
  }
});

test('a list that starts at another number', () => {
  const list = n.orderedList.create({ start: 5 }, names(3).map((name) => n.listItem.create(null, p(name))));
  const { cursors, ann } = together([list, end()], 'item 2', lift, ['item 3']);
  assert.deepEqual(cursors, ['item 3+|']);
  const { all: [other] } = people(1, [list, end()]);
  other.edit('item 2', lift);
  assert.deepEqual(ann.state.doc.children.map((block) => block.attrs), other.state.doc.children.map((block) => block.attrs), 'the numbers are as without anybody else');
});

test('changes that are no split are written as they always were, with somebody else in the list', () => {
  const nested = n.bulletList.create(null, [n.listItem.create(null, p('one', bullets(['two', 'three', 'four']))), n.listItem.create(null, p('five'))]);
  const changes: Record<string, (state: EditorState) => Transaction> = {
    typing: (state) => state.tr.insertText('more', state.selection.to),
    'an item split in two': (state) => state.tr.split(state.selection.from + 1, 2),
    'an item taken away': (state) => state.tr.delete(state.selection.$from.before(-1), state.selection.$from.after(-1)),
    'an item under another one moved out': lift,
    'two lines changed': (state) => state.tr.insertText('more', state.selection.to).insertText('more', state.doc.content.size + 3),
    'one more line': (state) => state.tr.insert(state.doc.content.size, end()),
    'Enter at the beginning of a line': (state) => state.tr.split(state.selection.from),
    'the page emptied but for one line': (state) => state.tr.replaceWith(0, state.doc.content.size, end()),
    'another item put into both halves': (state) => {
      const extra = bullets(['new']).child(0);
      const list = state.doc.child(0);
      return state.tr.replaceWith(0, list.nodeSize, [list.copy(list.content.addToEnd(extra)), end(), list.copy(list.content.addToEnd(extra))]);
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const at of ['three', 'four']) {
      const written = [false, true].map((asBefore) => Y.encodeStateAsUpdate(together([nested, end()], 'three', change, [at], asBefore).ann.doc));
      assert.deepEqual(written[0], written[1], `${name}, somebody in ${at}`);
    }
  }
});

test('a split whose lower half is made another kind of list is written as it always was', () => {
  const change = (state: EditorState) => {
    const list = state.doc.child(0);
    return state.tr.replaceWith(0, list.nodeSize, [n.bulletList.create(null, list.child(0)), end(), n.orderedList.create(null, list.child(2))]);
  };
  const written = [false, true].map((asBefore) => Y.encodeStateAsUpdate(together([bullets(names(3)), end()], 'item 2', change, ['item 3'], asBefore).ann.doc));
  assert.deepEqual(written[0], written[1]);
});

test('typing letter by letter, and Enter, in a line that somebody else is in', () => {
  const written = [false, true].map((asBefore) => {
    const { all: [ann, ben], sync } = people(2, [bullets(names(3)), end()], asBefore);
    ben.goTo('item 2');
    sync();
    ann.goTo('item 2');
    for (const letter of 'abc') ann.type(letter);
    ann.dispatch(ann.state.tr.split(ann.state.selection.from - 2));
    sync();
    return Y.encodeStateAsUpdate(ann.doc);
  });
  assert.deepEqual(written[0], written[1]);
});

test('a cursor that makes no sense, as anybody may send one, is as good as none', () => {
  const { all: [ann, ben], sync } = people(2, [bullets(names(3)), end()]);
  for (const cursor of [5, {}, { head: null }, { head: 5 }, { head: {} }, { head: { item: { client: 'x', clock: -1 } } }, { head: { type: { client: 100, clock: 1e9 } } }, { head: { tname: 'elsewhere' } }]) {
    ben.awareness.setLocalStateField('cursor', cursor);
    sync();
    ann.edit('item 2', lift);
    assert.equal(sync(), split(names(3), 2, 'paragraph'), JSON.stringify(cursor));
    ann.undo.undo();
  }
});

test('in the editor it comes before the part that writes a change into the live document', () => {
  assert.ok(KeepPlaces.config.priority! > Collaboration.config.priority!);
});

test('a list that y-prosemirror has no note of is left to y-prosemirror', () => {
  const { all: [ann, ben], sync } = people(2, [n.bulletList.create(null, ['above', 'mine', 'theirs'].map((item) => n.listItem.create(null, p(item))))]);
  ben.goTo('theirs');
  sync();
  const parted = ann.state.apply(ann.state.tr.setSelection(TextSelection.near(ann.state.doc.resolve(12))));
  let next: PmNode | null = null;
  assert.ok(liftListItem(n.listItem)(parted, (tr) => (next = tr.doc)));
  const page = { doc: ann.doc, type: ann.doc.getXmlFragment('default'), mapping: new Map(), isOMark: new Map() };
  assert.equal(keepPlaces(page, next!, ann.awareness), null);
});
