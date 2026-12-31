import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JSONContent } from '@tiptap/core';
import type { SharedPage } from '../src/api.ts';
import { sharedText, wouldLoseWords, type SharedSave } from '../src/shared-text.ts';

const text = (words: string): JSONContent => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }] });
const same = (a: JSONContent, b: JSONContent) => JSON.stringify(a) === JSON.stringify(b);

/** A server with one page. `fail`: how the next save ends, and whether it was stored all the same. */
function server(words: string | null) {
  const state = {
    version: words === null ? 0 : 1,
    content: words === null ? null : JSON.stringify(text(words)),
    sent: [] as SharedSave[],
    reads: 0,
    down: false,
    fail: null as { error: Error; stored: boolean } | null,
    /** Before this many of the next saves somebody else saves. */
    busy: 0,
    /** Whether a refusal says which version is stored; an older API does not. */
    names: true,
    /** Somebody else saves. */
    other(theirs: string) {
      state.version += 1;
      state.content = JSON.stringify(text(theirs));
    },
  };
  const read = async () => {
    if (state.down) throw noAnswer();
    state.reads += 1;
    const doc = { id: 'doc-1', position: 'k', type: 'doc', content: state.content, version: state.version };
    return { permission: 'edit', page: { id: 'p', title: null }, blocks: [{ id: 'x', type: 'paragraph' }, ...(state.version ? [doc] : [])] } as unknown as SharedPage;
  };
  const write = async (save: SharedSave) => {
    state.sent.push(save);
    const { fail } = state;
    state.fail = null;
    if (fail && !fail.stored) throw fail.error;
    if (state.busy > 0) {
      state.busy -= 1;
      state.other('theirs');
    }
    const at = state.version ? { id: 'doc-1', position: 'k', version: state.version } : null;
    if (save.baseVersion !== state.version) throw Object.assign(refusal(409), { payload: state.names ? { stored: at } : {} });
    state.version += 1;
    state.content = save.content;
    if (fail) throw fail.error;
    return { id: 'doc-1', position: save.position, version: state.version };
  };
  return { state, page: sharedText({ read, write }, same) };
}
const refusal = (status: number) => Object.assign(new Error(`status ${status}`), { status });
const noAnswer = () => new TypeError('Failed to fetch');
const stored = (state: { content: string | null }) => JSON.parse(state.content!).content[0].content[0].text as string;

test('a save goes on from the version that is shown, and the next one from what it stored', async () => {
  const { state, page } = server('hello');
  assert.deepEqual((await page.load()).text, text('hello'));
  await page.store(text('hello you'));
  await page.store(text('hello you two'));
  assert.deepEqual(state.sent.map((s) => [s.blockId, s.position, s.type, s.baseVersion]), [['doc-1', 'k', 'doc', 1], ['doc-1', 'k', 'doc', 2]]);
  assert.equal(stored(state), 'hello you two');
  assert.equal(state.reads, 1);
  const other = server('hello');
  await other.page.store(text('x')).catch(() => {});
  assert.match(state.sent[0].writer, /^[0-9a-f-]{36}$/);
  assert.equal(state.sent[1].writer, state.sent[0].writer);
  assert.notEqual(other.state.sent[0].writer, state.sent[0].writer);
});

test('the first words on a page nobody has written are stored, and the next save goes to the block they got', async () => {
  const { state, page } = server(null);
  assert.equal((await page.load()).text, null);
  await page.store(text('first'));
  await page.store(text('first words'));
  assert.deepEqual(state.sent.map((s) => [s.blockId, s.position, s.baseVersion]), [['new', 'V', 0], ['doc-1', 'V', 1]]);
});

test('a version that was not shown is not replaced, until the person says so', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.other('theirs');
  await assert.rejects(page.store(text('mine')), { status: 409 });
  await assert.rejects(page.store(text('mine again')), { status: 409 });
  assert.equal(stored(state), 'theirs');
  await page.replaceStored(text('mine again'));
  assert.equal(stored(state), 'mine again');
  await page.store(text('and on'));
  assert.equal(stored(state), 'and on');
});

test('loading their version goes on from it', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.other('theirs');
  await assert.rejects(page.store(text('mine')), { status: 409 });
  assert.deepEqual((await page.load()).text, text('theirs'));
  await page.store(text('theirs and mine'));
  assert.equal(stored(state), 'theirs and mine');
});

for (const [name, error] of [['the network was lost', noAnswer()], ['a gateway gave up', refusal(502)]] as const) {
  test(`a save that was stored although ${name} is not taken for somebody else's`, async () => {
    const { state, page } = server('hello');
    await page.load();
    state.fail = { error, stored: true };
    await assert.rejects(page.store(text('one')), error);
    await page.store(text('one two'));
    assert.equal(stored(state), 'one two');
  });
}

test('the same text is sent again after a failure: it replaces only what this browser has shown or stored', async () => {
  for (const wasStored of [true, false]) {
    for (const other of [false, true]) {
      const { state, page } = server('hello');
      await page.load();
      state.fail = { error: noAnswer(), stored: wasStored };
      await assert.rejects(page.store(text('one')));
      if (other) state.other('theirs');
      if (other) await assert.rejects(page.store(text('one')), { status: 409 });
      else await page.store(text('one'));
      assert.equal(stored(state), other ? 'theirs' : 'one', `stored without an answer: ${wasStored}`);
    }
  }
});

test('a save that was lost is followed by the next, and somebody else’s save in between is noticed', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.fail = { error: noAnswer(), stored: false };
  await assert.rejects(page.store(text('one')));
  await page.store(text('one two'));
  assert.equal(stored(state), 'one two');

  state.fail = { error: noAnswer(), stored: false };
  await assert.rejects(page.store(text('three')));
  state.other('theirs');
  await assert.rejects(page.store(text('three four')), { status: 409 });
  assert.equal(stored(state), 'theirs');
});

test('the same on a page nobody has written: a first save without an answer', async () => {
  for (const wasStored of [true, false]) {
    const { state, page } = server(null);
    await page.load();
    state.fail = { error: noAnswer(), stored: wasStored };
    await assert.rejects(page.store(text('first')));
    await page.store(text('first words'));
    assert.equal(stored(state), 'first words');
  }
});

test('while it is not known whether a save was stored, nothing further is sent', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.fail = { error: noAnswer(), stored: true };
  await assert.rejects(page.store(text('one')));
  state.down = true;
  await assert.rejects(page.store(text('one two')), TypeError);
  state.down = false;
  assert.equal(state.sent.length, 1);
  await page.store(text('one two three'));
  assert.equal(stored(state), 'one two three');
});

test('a refusal is an answer: nothing is read before the next save', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.fail = { error: refusal(400), stored: false };
  await assert.rejects(page.store(text('too large')), { status: 400 });
  await page.store(text('smaller'));
  assert.equal(state.reads, 1);
  assert.equal(stored(state), 'smaller');
});

test('once the stored page is shown, an earlier save without an answer no longer matters', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.fail = { error: noAnswer(), stored: false };
  await assert.rejects(page.replaceStored(text('mine')));
  await page.load();
  const { reads } = state;
  await page.store(text('hello you'));
  assert.equal(state.reads, reads);
  assert.equal(stored(state), 'hello you');
});

test('a browser without crypto.randomUUID shows the page, and saves with a number of the kind the server takes', async (t) => {
  t.mock.property(Crypto.prototype, 'randomUUID', undefined as unknown as Crypto['randomUUID']);
  const { state, page } = server('hello');
  assert.deepEqual((await page.load()).text, text('hello'));
  await page.store(text('hello you'));
  assert.match(state.sent[0].writer, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('no random number is made before the first save', async (t) => {
  const values = t.mock.method(globalThis.crypto, 'getRandomValues');
  const uuid = t.mock.method(globalThis.crypto, 'randomUUID');
  const { page } = server('hello');
  await page.load();
  assert.equal(values.mock.callCount() + uuid.mock.callCount(), 0);
  await page.store(text('one'));
  await page.store(text('two'));
  assert.equal(values.mock.callCount() + uuid.mock.callCount(), 1);
});

test('"Keep mine" while somebody is writing: it tries again at once, each time from the version just answered', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.busy = 4;
  await page.replaceStored(text('mine'));
  assert.equal(stored(state), 'mine');
  assert.deepEqual(state.sent.map((s) => s.baseVersion), [1, 2, 3, 4, 5]);
  assert.equal(state.reads, 2, 'the page was read once when it was opened and once for the first try');
  await page.store(text('mine and more'));
  assert.equal(stored(state), 'mine and more');
});

test('after five tries it is said that somebody is writing, and theirs stays', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.busy = 9;
  await assert.rejects(page.replaceStored(text('mine')), { status: 409 });
  assert.equal(state.sent.length, 5);
  assert.equal(stored(state), 'theirs');
});

test('an older API does not say which version is stored: the page is read before every try', async () => {
  const { state, page } = server('hello');
  await page.load();
  state.names = false;
  state.busy = 2;
  await page.replaceStored(text('mine'));
  assert.equal(stored(state), 'mine');
  assert.equal(state.reads, 4);
});

test('their text is removed while "Keep mine" is on its way: it is written as the first text of the page', async () => {
  const { state, page } = server('hello');
  await page.load();
  const other = state.other;
  state.other = () => Object.assign(state, { version: 0, content: null });
  state.busy = 1;
  await page.replaceStored(text('mine'));
  state.other = other;
  assert.equal(stored(state), 'mine');
  assert.deepEqual(state.sent.map((s) => [s.blockId, s.baseVersion]), [['doc-1', 1], ['new', 0]]);
});

test('"Keep mine" is not repeated after any other answer than that the page has changed', async () => {
  for (const error of [refusal(429), refusal(500), noAnswer()]) {
    const { state, page } = server('hello');
    await page.load();
    state.fail = { error, stored: false };
    await assert.rejects(page.replaceStored(text('mine')), error);
    assert.equal(state.sent.length, 1);
  }
});

test('words would be lost from the first change on until they are stored, or until the visitor has given them up', () => {
  assert.equal(wouldLoseWords('idle', null), false, 'only read');
  assert.equal(wouldLoseWords('saving', null), true, 'not sent yet, on their way, or put off');
  assert.equal(wouldLoseWords('refused', null), true);
  assert.equal(wouldLoseWords('saved', null), false);
  assert.equal(wouldLoseWords('idle', { choice: null, error: null }), true, 'somebody else changed the page, and the question waits');
  assert.equal(wouldLoseWords('idle', { choice: null, error: 'Could not save your version.' }), true);
  assert.equal(wouldLoseWords('idle', { choice: 'mine', error: null }), true, 'on their way');
  assert.equal(wouldLoseWords('idle', { choice: 'theirs', error: null }), false, 'given up');
});
