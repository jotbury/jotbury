import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Editor } from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { samePage } from '../src/editor/collab/live-trail.ts';
import { showChange } from '../src/editor/collab/show-change.ts';
import { n, outline, page as pageOf, schema } from './live-people.ts';

const line = (text: string) => n.paragraph.create(null, text ? schema.text(text) : null);
const list = (...points: string[]) => n.bulletList.create(null, points.map((text) => n.listItem.create(null, line(text))));
const page = (...blocks: Array<string | PmNode>) => pageOf(...blocks.map((block) => (typeof block === 'string' ? line(block) : block)));

/** An editor whose cursor stands behind `text`. */
function editorWith(doc: PmNode, text: string) {
  let at = 0;
  doc.descendants((node, pos) => {
    if (node.isText && node.text!.includes(text)) at = pos + node.text!.indexOf(text) + text.length;
  });
  const sent: Transaction[] = [];
  const editor = {
    state: EditorState.create({ doc, selection: TextSelection.create(doc, at), plugins: [history()] }),
    view: {
      dispatch(tr: Transaction) {
        sent.push(tr);
        editor.state = editor.state.apply(tr);
      },
    },
  };
  const shows = (now: PmNode) => showChange(editor as unknown as Editor, now);
  /** The line of the cursor, with "|" where it stands. */
  const cursor = () => {
    const { $head } = editor.state.selection;
    return `${$head.parent.textContent.slice(0, $head.parentOffset)}|${$head.parent.textContent.slice($head.parentOffset)}`;
  };
  return { editor, sent, shows, cursor };
}

const changes: Array<[what: string, from: PmNode, to: PmNode]> = [
  ['a line above became longer, and one is new below', page('one', 'mine', 'three'), page('one theirs', 'mine', 'three', 'four')],
  ['a line above is gone', page('one', 'two', 'mine'), page('mine')],
  ['the same letters at both ends of a line', page('aa', 'mine'), page('aaaa', 'mine')],
  ['letters gone from the middle', page('abcabc', 'mine'), page('abc', 'mine')],
  ['points of a list', page(list('a', 'mine', 'c')), page(list('a theirs', 'mine', 'new', 'c'))],
  ['a line became something else', page('one', 'mine'), page(n.heading.create(null, schema.text('one')), 'mine')],
];
for (const [what, from, to] of changes) {
  test(`others changed the page: ${what}. The cursor stays in its line`, () => {
    const { editor, sent, shows, cursor } = editorWith(from, 'mi');
    shows(to);
    assert.equal(outline(editor.state.doc), outline(to));
    assert.ok(samePage(editor.state.doc, to));
    assert.equal(cursor(), 'mi|ne');
    assert.equal(sent.length, 1);
  });
}

test('the cursor stands in a line that somebody else changed: it stays between the same letters', () => {
  const { shows, cursor } = editorWith(page('one two three'), 'one');
  shows(page('one two, and three'));
  assert.equal(cursor(), 'one| two, and three');
});

test('undo takes back what this person wrote, and nothing of the others', () => {
  const { editor, shows } = editorWith(page('one', 'two'), 'two');
  editor.view.dispatch(editor.state.tr.insertText(' mine'));
  shows(page('new', 'one theirs', 'two mine'));
  undo(editor.state, editor.view.dispatch);
  assert.equal(outline(editor.state.doc), outline(page('new', 'one theirs', 'two')));
});

test('the page is on the screen already: nothing is done', () => {
  const { sent, shows } = editorWith(page('one', list('two')), 'one');
  shows(page('one', list('two')));
  assert.equal(sent.length, 0);
});
