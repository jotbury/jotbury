import assert from 'node:assert/strict';
import { beforeEach, test, type TestContext } from 'node:test';
import type { Command, Editor } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { LateInsert } from '../src/editor/late-insert.ts';

// What a person sees of this is tested in a browser, in apps/e2e/tests/pictures.spec.ts.

const { nodes } = new Schema({ nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} } });
const docOf = (lines: string[]) => nodes.doc.create(null, lines.map((words) => nodes.paragraph.create(null, nodes.text.schema.text(words))));

/** Its caret is behind `at`; what is put in is written there. `takes`: whether it takes that. */
function editorWith(lines: string[], at: string, { focused = false, takes = true, isDestroyed = false } = {}) {
  const doc = docOf(lines);
  let caret = 0;
  doc.descendants((node, pos) => {
    if (node.isText && node.text === at) caret = pos + node.nodeSize;
  });
  const state = EditorState.create({ doc, selection: TextSelection.create(doc, caret) });
  const put: string[] = [];
  let moved = 0;
  let taken = 0;
  const steps = {
    setTextSelection: (place: number) => ((caret = place), moved++, steps),
    focus: () => (taken++, steps),
    command: () => steps,
    run: () => (takes && put.push(doc.resolve(caret).parent.textContent), takes),
  };
  const editor = { state, isDestroyed, view: { dom: {}, hasFocus: () => focused }, chain: () => steps };
  const jump = () => (editor.state = state.apply(state.tr.setSelection(TextSelection.atStart(doc))));
  return { editor: editor as unknown as Editor, put, moved: () => moved, focusTaken: () => taken, jump };
}
const what: Command = () => true;

/** What has the keyboard: a field, perhaps in a panel, or something else. */
function active(field: { in?: string } | null, isField = true): void {
  const element = field && { matches: () => isField, closest: (panel: string) => (panel === field.in ? {} : null) };
  Object.assign(globalThis, { document: { activeElement: element } });
}
beforeEach(() => active(null));

/** Lets time pass, and what waits for it go on in between. */
async function pass(t: TestContext, ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 100) {
    t.mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('the page has the same editor as before: it goes in where the caret is now, and whether it was taken is said', async () => {
  const late = new LateInsert();
  const { editor, put, moved } = editorWith(['One', 'Two'], 'Two');
  late.shown(editor, true);
  assert.equal(await late.begin(editor)(what), true);
  assert.deepEqual(put, ['Two']);
  // A selected block stays selected.
  assert.equal(moved(), 0);

  const refusing = editorWith(['One'], 'One', { takes: false }).editor;
  late.shown(refusing, true);
  assert.equal(await late.begin(refusing)(what), false);
});

test('the page has another editor by now: it goes in there, where the person was; or where they are writing in it', async () => {
  const late = new LateInsert();
  const before = editorWith(['One', 'Two'], 'Two');
  const now = editorWith(['New', 'One', 'Two'], 'New');
  late.shown(now.editor, true);
  assert.equal(await late.begin(before.editor)(what), true);
  assert.deepEqual([before.put, now.put], [[], ['Two']]);

  // Its caret jumps when the old editor goes.
  const putIn = late.begin(before.editor);
  before.jump();
  await putIn(what);
  assert.deepEqual(now.put, ['Two', 'Two']);

  const writing = editorWith(['New', 'One', 'Two'], 'New', { focused: true });
  late.shown(writing.editor, true);
  await late.begin(before.editor)(what);
  assert.deepEqual(writing.put, ['New']);

  await late.begin(null)(what);
  late.shown(now.editor, true);
  await late.begin(null)(what);
  assert.deepEqual([writing.put, now.put], [['New', 'New'], ['Two', 'Two', 'Two']]);
});

test('the page cannot be typed in: it waits until it can be, for half a minute', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = new LateInsert();
  const { editor, put } = editorWith(['One'], 'One');
  late.shown(null, true);
  let answers: boolean[] = [];
  void late.begin(editor)(what).then((isIn) => answers.push(isIn));
  await pass(t, 20_000);
  assert.deepEqual([answers, put], [[], []]);
  late.shown(editor, true);
  await pass(t, 200);
  assert.deepEqual([answers, put], [[true], ['One']]);

  answers = [];
  late.shown(null, true);
  void late.begin(editor)(what).then((isIn) => answers.push(isIn));
  await pass(t, 29_000);
  assert.deepEqual(answers, []);
  await pass(t, 2_000);
  assert.deepEqual([answers, put], [[false], ['One']]);
});

test('the page was left, or may not be written any more: nothing goes in, and that is said at once', async () => {
  const late = new LateInsert();
  const { editor, put } = editorWith(['One'], 'One');
  late.shown(null, false);
  assert.equal(await late.begin(editor)(what), false);
  assert.deepEqual(put, []);
});

test('the page is just going over to its next editor: it waits for that one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = new LateInsert();
  const old = editorWith(['One'], 'One', { isDestroyed: true });
  const next = editorWith(['One'], 'One');
  late.shown(old.editor, true);
  const isIn = late.begin(old.editor)(what);
  await pass(t, 200);
  late.shown(next.editor, true);
  await pass(t, 200);
  assert.equal(await isIn, true);
  assert.deepEqual([old.put, next.put], [[], ['One']]);
});

test('the person writes somewhere else by then: the keyboard stays there; from a panel that closes they go on in the text', async () => {
  const late = new LateInsert();
  const { editor, put, focusTaken } = editorWith(['One'], 'One');
  late.shown(editor, true);
  active({});
  await late.begin(editor)(what);
  active({ in: '.panel' });
  await late.begin(editor)(what);
  await late.begin(editor, '.other')(what);
  assert.deepEqual([put.length, focusTaken()], [3, 0]);

  await late.begin(editor, '.panel')(what);
  assert.equal(focusTaken(), 1);
  active({}, false);
  await late.begin(editor)(what);
  assert.equal(focusTaken(), 2);
  Object.assign(globalThis, { document: { activeElement: editor.view.dom } });
  await late.begin(editor)(what);
  assert.equal(focusTaken(), 3);
});
