import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Schema, type Node as PmNode } from '@tiptap/pm/model';
import { prosemirrorToYDoc } from 'y-prosemirror';
import * as Y from 'yjs';
import type { StoredPage } from '../src/editor/collab/live-trail.ts';
import type { JotburyCollabProviderOptions } from '../src/editor/collab/provider.ts';

// Letters of somebody who has left a page while it was getting its new live document. The connection and the server's REST
// answers are stand-ins here; in a browser: apps/e2e/tests/together.spec.ts.

interface Connection {
  opts: JotburyCollabProviderOptions;
  ended: number;
  hasAll: boolean;
}
const stand = {
  connections: [] as Connection[],
  saves: [] as unknown[][],
  save: async (): Promise<unknown> => undefined,
};
Object.assign(globalThis, { stand });
registerHooks({
  load: (url, context, next) => {
    const module = (source: string) => ({ format: 'module' as const, shortCircuit: true, source });
    if (url.endsWith('/src/api.ts'))
      return module(`const save = (...sent) => (stand.saves.push(sent), stand.save());
        export const api = { whoAmI: async () => ({ user: { id: 'me', name: 'Me' } }), updateBlock: save, createBlock: save };`);
    if (url.endsWith('/src/editor/collab/provider.ts'))
      return module(`export class JotburyCollabProvider {
        ended = 0; hasAll = true;
        constructor(opts) { this.opts = opts; stand.connections.push(this); }
        sendAll = async () => this.hasAll;
        destroy() { this.ended += 1; }
      }`);
    return next(url, context);
  },
});
const { keepLetters } = await import('../src/late-letters.ts');
const { forgetLateSave, forgetLateSaves, lateWords } = await import('../src/late-saves.ts');
const { signedOut } = await import('../src/sign-out.ts');
const { liveJson } = await import('../src/editor/collab/live-trail.ts');

const schema = new Schema({ nodes: { doc: { content: 'block+' }, paragraph: { group: 'block', content: 'text*' }, text: {} } });
const page = (...lines: string[]): PmNode => schema.node('doc', null, lines.map((line) => schema.node('paragraph', null, line ? [schema.text(line)] : [])));
/** A live document with this text, which shares nothing with any other. */
const live = (...lines: string[]): Y.Doc => prosemirrorToYDoc(page(...lines), 'default');
const settle = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
/** Each look at the clock starts the next one. */
const tenSeconds = () => {
  for (let i = 0; i <= 100; i++) mock.timers.tick(100);
};
const warnings: unknown[][] = [];

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout'] });
  mock.method(console, 'warn', (...said: unknown[]) => void warnings.push(said));
});
afterEach(async () => {
  forgetLateSaves();
  // A connection that nobody waits for any more ends by itself.
  tenSeconds();
  await settle();
  assert.ok(stand.connections.every(({ ended }) => ended === 1));
  Object.assign(stand, { connections: [], saves: [], save: async () => undefined });
  warnings.length = 0;
  mock.timers.reset();
  mock.restoreAll();
});

/** The person has typed "two" behind "one" and left. `stored`: the page on the server, which `now` can change. */
function leave(stored = page('one'), fails = false, typedIn = live('one two')) {
  const server = { page: { id: 'block', version: 7, doc: stored.toJSON() } as StoredPage, reads: 0, fails };
  keepLetters('page', { before: page('one'), after: page('one two'), typedIn }, async () => {
    server.reads += 1;
    if (server.fails) throw new Error('no network');
    return server.page;
  });
  return Object.assign(server, { has: (...lines: string[]) => (server.page = { ...server.page, doc: page(...lines).toJSON() }) });
}
/** The live document with this text arrives on the newest connection. Answers with whether it is wanted. */
const arrive = (...lines: string[]) => arriveAs(live(...lines));
async function arriveAs(server: Y.Doc) {
  await settle();
  const { opts } = stand.connections.at(-1)!;
  Y.applyUpdate(opts.doc, Y.encodeStateAsUpdate(server));
  const wanted = opts.onArrived!(false);
  return { opts, wanted, text: () => liveJson(opts.doc) };
}
const isOver = () => lateWords('page') === null;

test('the letters go into the new live document, and are done once the server has them and the page is stored with them', async () => {
  const server = leave();
  const { opts, wanted, text } = await arrive('one');
  assert.equal(wanted, true);
  assert.deepEqual(text(), page('one two').toJSON());
  assert.equal(opts.awareness!.getLocalState(), null, 'nobody sees this person on the page');
  server.has('one two');
  opts.onStatusChange('connected');
  await settle();
  assert.equal(isOver(), true);
  assert.equal(stand.connections.length, 1);
  assert.equal(stand.connections[0].ended, 1);
  assert.deepEqual(stand.saves, []);
  assert.deepEqual(warnings, []);
});

test('the page has the letters already: nobody connects', async () => {
  leave(page('one two'));
  await settle();
  assert.equal(isOver(), true);
  assert.equal(stand.connections.length, 0);
});

test('the live document has them already, although the stored page did not: they do not go in twice', async () => {
  const server = leave();
  const { opts, wanted, text } = await arrive('one two');
  assert.equal(wanted, true);
  assert.deepEqual(text(), page('one two').toJSON());
  server.has('one two');
  opts.onStatusChange('connected');
  await settle();
  assert.equal(isOver(), true);
});

test('the answer that the server has them is lost: they are looked for first, and do not go in a second time', async () => {
  const server = leave();
  const { opts } = await arrive('one');
  stand.connections[0].hasAll = false;
  opts.onStatusChange('connected');
  await settle();
  assert.equal(isOver(), false);
  server.has('one two');
  mock.timers.tick(1_000);
  await settle();
  assert.equal(isOver(), true);
  assert.equal(stand.connections.length, 1);
});

test('the server does not answer whether it has them, and somebody else has changed the page meanwhile: they are not taken for stored', async () => {
  const server = leave();
  const { opts } = await arrive('one');
  stand.connections[0].hasAll = false;
  server.has('one by Eve');
  opts.onStatusChange('connected');
  await settle();
  assert.equal(isOver(), false);
  mock.timers.tick(1_000);
  await settle();
  assert.equal(stand.connections.length, 2);
});

test('the server had them, and its document was replaced before it stored them: they go into the next one', async () => {
  const server = leave();
  (await arrive('one')).opts.onStatusChange('connected');
  await settle();
  assert.equal(isOver(), false);
  mock.timers.tick(1_000);
  const { opts, text } = await arrive('one');
  assert.equal(stand.connections.length, 2);
  assert.deepEqual(text(), page('one two').toJSON());
  server.has('one two');
  opts.onStatusChange('connected');
  await settle();
  assert.equal(isOver(), true);
});

for (const arrived of [false, true]) {
  test(`the letters are in the new document already, on their way to the server, and ${arrived ? 'arrive after all' : 'are lost there'}: they are on the page once, also when somebody else has changed that line`, async () => {
    const theirs = live('one');
    const typedIn = new Y.Doc();
    Y.applyUpdate(typedIn, Y.encodeStateAsUpdate(theirs));
    const textOf = (doc: Y.Doc) => (doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
    textOf(typedIn).insert(3, ' two');
    textOf(theirs).insert(0, 'Eve: ');
    const server = leave(page('one'), false, typedIn);
    if (arrived) Y.applyUpdate(theirs, Y.encodeStateAsUpdate(typedIn));
    const { opts, wanted, text } = await arriveAs(theirs);
    assert.equal(wanted, true);
    assert.deepEqual(text(), page('Eve: one two').toJSON());
    // The very same edits: they cannot come in a second time.
    Y.applyUpdate(opts.doc, Y.encodeStateAsUpdate(typedIn));
    assert.deepEqual(text(), page('Eve: one two').toJSON());
    server.has('Eve: one two');
    opts.onStatusChange('connected');
    await settle();
    assert.equal(isOver(), true);
  });
}

test('somebody has changed that line meanwhile: theirs stays, and the letters wait until the page is opened again', async () => {
  leave();
  const { wanted, text } = await arrive('one by Eve');
  assert.equal(wanted, false);
  assert.deepEqual(text(), page('one by Eve').toJSON());
  await settle();
  mock.timers.tick(600_000);
  await settle();
  assert.equal(stand.connections.length, 1, 'not tried again');
  assert.deepEqual(lateWords('page')!.trail.latest.toJSON(), page('one two').toJSON());
  assert.deepEqual(lateWords('page')!.goOnFrom({ id: null, version: null, doc: null, writtenBy: null } as StoredPage), []);
  assert.equal(warnings.length, 1);
});

for (const [what, happens] of [
  ['the connection is lost', (opts: JotburyCollabProviderOptions) => opts.onStatusChange('offline')],
  ['the document is replaced once more', (opts: JotburyCollabProviderOptions) => opts.onReload(false)],
  ['the document does not come within ten seconds', tenSeconds],
  ['the page is still getting its new document', (opts: JotburyCollabProviderOptions) => {
    opts.onReadOnlyChange(true, true);
    assert.equal(opts.onArrived!(true), false);
  }],
] as const) {
  test(`${what}: the letters are tried again`, async () => {
    leave();
    await settle();
    const [first] = stand.connections;
    first.opts.onStatusChange('connecting');
    happens(first.opts);
    await settle();
    assert.equal(first.ended, 1);
    assert.equal(isOver(), false);
    mock.timers.tick(1_000);
    assert.equal((await arrive('one')).wanted, true);
    assert.equal(stand.connections.length, 2);
    assert.deepEqual(warnings, []);
  });
}

test('the person may only read the page now: nothing goes in, it is not tried again, and the console says so', async () => {
  leave();
  await settle();
  const [{ opts }] = stand.connections;
  opts.onReadOnlyChange(true, false);
  assert.equal((await arrive('one')).wanted, false);
  await settle();
  assert.equal(isOver(), true);
  assert.deepEqual(stand.saves, []);
  assert.equal(warnings.length, 1);
});

test('the page could not be written for a moment, and can be again when the document arrives: the letters go in', async () => {
  leave();
  await settle();
  const [{ opts }] = stand.connections;
  opts.onReadOnlyChange(true, true);
  opts.onReadOnlyChange(false, false);
  assert.equal((await arrive('one')).wanted, true);
});

for (const [what, isSameDocument, isBefore] of [
  ['a mention was refused before the letters were typed, and the page still has its document: they get there without it, once', true, true],
  ['a mention came with the letters, and the page has a new document: they get there without it, once', false, false],
  ['a mention was refused before the letters were typed, and the page has a new document: the person is asked', false, true],
] as const) {
  test(what, async () => {
    const withMention = new Schema({
      nodes: {
        doc: { content: 'block+' },
        paragraph: { group: 'block', content: 'inline*' },
        text: { group: 'inline' },
        mention: { group: 'inline', inline: true, attrs: { label: {} } },
      },
    });
    const lines = (...all: string[]) => withMention.node('doc', null, all.map((text) => withMention.node('paragraph', null, text.split(/(@Olive)/).filter(Boolean)
      .map((part) => (part === '@Olive' ? withMention.node('mention', { label: 'Olive' }) : withMention.text(part))))));
    const theirs = prosemirrorToYDoc(lines('one'), 'default');
    const typedIn = new Y.Doc();
    Y.applyUpdate(typedIn, Y.encodeStateAsUpdate(theirs));
    const written = prosemirrorToYDoc(lines('Ask @Olive two'), 'default').getXmlFragment('default').get(0).clone() as Y.XmlElement;
    typedIn.getXmlFragment('default').insert(1, [written]);
    const server = { page: { id: 'block', version: 7, doc: lines('one').toJSON() } as StoredPage };
    keepLetters('page', { before: isBefore ? lines('one', 'Ask @Olive') : lines('one'), after: lines('one', 'Ask @Olive two'), typedIn }, async () => server.page);
    await settle();
    stand.connections[0].opts.onLinksRefused!(false);
    stand.connections[0].opts.onLinksRefused!(true);
    const { opts, wanted, text } = await arriveAs(isSameDocument ? theirs : prosemirrorToYDoc(lines('one'), 'default'));
    if (!isSameDocument && isBefore) return assert.equal(wanted, false, 'nobody knows what the server has');
    assert.equal(wanted, true);
    assert.deepEqual(text(), lines('one', 'Ask  two').toJSON());
    server.page = { ...server.page, doc: lines('one', 'Ask  two').toJSON() };
    opts.onStatusChange('connected');
    await settle();
    assert.equal(isOver(), true);
    assert.equal(stand.connections.length, 1);
    assert.deepEqual(warnings, []);
  });
}

test('without live editing they are saved over the version that was read, and only over the text they were typed in', async () => {
  leave();
  await settle();
  stand.connections[0].opts.onStatusChange('disabled');
  await settle();
  assert.deepEqual(stand.saves, [['block', JSON.stringify(page('one two')), 7]]);
  assert.equal(isOver(), true);
});

test('without live editing, on a page that has no text yet', async () => {
  const empty = { id: null, version: null, doc: null } as StoredPage;
  keepLetters('page', { before: page(''), after: page('two'), typedIn: live('two') }, async () => empty);
  await settle();
  stand.connections[0].opts.onStatusChange('disabled');
  await settle();
  assert.deepEqual(stand.saves, [['page', 'doc', JSON.stringify(page('two'))]]);
});

test('without live editing, when somebody has changed the page: nothing is saved over it', async () => {
  const server = leave();
  await settle();
  server.has('one by Eve');
  stand.connections[0].opts.onStatusChange('disabled');
  await settle();
  assert.deepEqual(stand.saves, []);
  assert.equal(isOver(), false);
  assert.equal(warnings.length, 1);
});

test('without live editing, when the page has the letters by now: no save', async () => {
  const server = leave();
  await settle();
  server.has('one two');
  stand.connections[0].opts.onStatusChange('disabled');
  await settle();
  assert.deepEqual(stand.saves, []);
  assert.equal(isOver(), true);
});

for (const when of ['before the connection', 'before the document arrives', 'before the save'] as const) {
  test(`the person logs out ${when}: nothing is sent in the name of the next one`, async () => {
    const server = leave();
    if (when === 'before the connection') signedOut();
    await settle();
    assert.equal(stand.connections.length, when === 'before the connection' ? 0 : 1);
    if (when === 'before the document arrives') {
      signedOut();
      const { wanted, text } = await arrive('one');
      assert.equal(wanted, false);
      assert.deepEqual(text(), page('one').toJSON());
    }
    if (when === 'before the save') {
      stand.connections[0].opts.onStatusChange('disabled');
      signedOut();
    }
    await settle();
    mock.timers.tick(600_000);
    await settle();
    assert.deepEqual(stand.saves, []);
    assert.equal(stand.connections.length <= 1, true);
    assert.ok(server.reads < 4);
  });
}

test('the page is opened again before the new document is here: the connection ends at once, and the page has the words', async () => {
  leave();
  await settle();
  forgetLateSave('page');
  mock.timers.tick(100);
  await settle();
  assert.equal(stand.connections[0].ended, 1);
  assert.deepEqual(stand.saves, []);
});

test('the page cannot be read: tried again', async () => {
  const server = leave(page('one'), true);
  await settle();
  assert.equal(stand.connections.length, 0);
  server.fails = false;
  mock.timers.tick(1_000);
  await settle();
  assert.equal(stand.connections.length, 1);
});
