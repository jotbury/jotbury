import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { ARRIVING } from '../src/editor/collab/keep-cursor.ts';
import { restoringHere, sendsFirst, wasStored } from '../src/editor/collab/same-document.ts';

// The browser, as far as the provider needs it: a server that can be away, or let nobody in.
let server: 'away' | 'silent' | 'refuses' | 'full' | 'busy' = 'away';
let tickets = 0;
let sockets: FakeSocket[] = [];

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  sent: Uint8Array[] = [];
  constructor() {
    super();
    sockets.push(this);
    if (server === 'refuses') queueMicrotask(() => this.close());
    if (server === 'full') queueMicrotask(() => this.close(4008, 'too many connections'));
  }
  send(message: Uint8Array) {
    this.sent.push(message);
  }
  close(code = 1006, reason = '') {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
  }
}
const screen = Object.assign(new EventTarget(), { hidden: false });
const show = (hidden: boolean) => {
  screen.hidden = hidden;
  screen.dispatchEvent(new Event('visibilitychange'));
};
Object.assign(globalThis, {
  document: screen,
  window: Object.assign(new EventTarget(), { location: { protocol: 'http:', host: 'jotbury.test' } }),
  WebSocket: FakeSocket,
  fetch: async () => {
    tickets += 1;
    if (server === 'away') throw new TypeError('failed to fetch');
    if (server === 'busy') return Response.json({ error: 'too many requests' }, { status: 429, headers: { 'retry-after': '40' } });
    return Response.json({ ticket: 't', readOnly: false });
  },
});
// Of the API client the provider only uses the token.
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/src/api.ts') ? { format: 'module', source: "export const getStoredToken = () => 'token';", shortCircuit: true } : next(url, context),
});
const { JotburyCollabProvider } = await import('../src/editor/collab/provider.ts');

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
async function pass(ms: number) {
  for (let passed = 0; passed < ms; passed += 50) {
    mock.timers.tick(50);
    await settle();
  }
}
const opened: Array<InstanceType<typeof JotburyCollabProvider>> = [];
function open() {
  const statuses: string[] = [];
  const told = { toStartOver: 0 };
  const provider = new JotburyCollabProvider({
    pageId: 'p', doc: new Y.Doc(), user: { id: 'u', name: 'U', color: '#000' },
    onStatusChange: (status) => statuses.push(status), onReadOnlyChange: () => {}, onReload: () => (told.toStartOver += 1),
  });
  opened.push(provider);
  return { provider, statuses, told };
}

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  server = 'away';
  tickets = 0;
  sockets = [];
  screen.hidden = false;
});
afterEach(() => {
  for (const provider of opened.splice(0)) provider.destroy();
  mock.timers.reset();
});

test('30 tabs hear that the server is back: one try each, within a second, and not all at once', async () => {
  const tabs = Array.from({ length: 30 }, open);
  await pass(9_000);
  tickets = 0;
  server = 'silent';
  for (const { provider } of tabs) assert.equal(provider.liveFirst(), 3_000);
  const perStep: number[] = [];
  for (let passed = 0; passed < 1_000; passed += 50) {
    const before = tickets;
    await pass(50);
    perStep.push(tickets - before);
  }
  assert.equal(tickets, 30);
  assert.equal(sockets.length, 30);
  assert.ok(Math.max(...perStep) < 15, `tries in each 50 ms: ${perStep}`);
  await pass(5_000);
  assert.equal(tickets, 30);
});

test('tabs that lost the server at the same moment do not try again at the same moment', async () => {
  Array.from({ length: 30 }, open);
  await settle();
  assert.equal(tickets, 30);
  await pass(450);
  assert.equal(tickets, 30);
  await pass(250);
  assert.ok(tickets > 30 && tickets < 60, `${tickets - 30} of 30 tried again after 0.7 s`);
  await pass(300);
  assert.equal(tickets, 60);
});

test('20 tabs are sent away at the same moment because the server could not check them: all come back within a second, not at once', async () => {
  server = 'silent';
  Array.from({ length: 20 }, open);
  await settle();
  assert.equal(sockets.length, 20);
  for (const socket of [...sockets]) socket.close(1013);
  const perStep: number[] = [];
  for (let passed = 0; passed < 1_000; passed += 50) {
    const before = sockets.length;
    await pass(50);
    perStep.push(sockets.length - before);
  }
  assert.equal(sockets.length, 40);
  assert.ok(Math.max(...perStep) < 12, `tries in each 50 ms: ${perStep}`);
});

test('whoever the server does not let in does not come back', async () => {
  server = 'silent';
  const { statuses } = open();
  await settle();
  sockets[0].close(4003);
  await pass(60_000);
  assert.equal(sockets.length, 1);
  assert.deepEqual(statuses, ['connecting', 'offline']);
});

test('a try that is under way is given its time, and no second one is made', async () => {
  const { provider } = open();
  assert.equal(provider.liveFirst(), 2_000, 'the server has not answered yet');
  server = 'silent';
  await pass(2_000);
  await settle();
  assert.equal(sockets.length, 1);
  tickets = 0;
  const left = provider.liveFirst();
  assert.ok(left >= 0 && left < 2_000, `${left} ms`);
  await pass(1_000);
  assert.equal(tickets, 0);
});

test('the server answers but live connections do not get through: not worth waiting for', async () => {
  server = 'refuses';
  const { provider } = open();
  await settle();
  assert.equal(provider.liveFirst(), 0);
  assert.equal(tickets, 1);
});

test('turned away for a minute until the person has chosen: the next try is made now, and the pauses are short again', async () => {
  server = 'refuses';
  const { provider } = open();
  await pass(60_000);
  // Until just after a try: the next one is at least 15 s away.
  for (tickets = 0; tickets === 0; ) await pass(50);
  tickets = 0;
  await pass(5_000);
  assert.equal(tickets, 0);
  provider.startAfresh();
  await pass(1_050);
  assert.ok(tickets >= 1, 'a try within a second');
  await pass(1_000);
  assert.ok(tickets >= 2, `and the next one a second later: ${tickets}`);
});

test('30 tabs may go live again at the same moment: one try each, and not all at once', async () => {
  const tabs = Array.from({ length: 30 }, open);
  await pass(9_000);
  tickets = 0;
  server = 'silent';
  for (const { provider } of tabs) provider.startAfresh();
  const perStep: number[] = [];
  for (let passed = 0; passed < 1_000; passed += 50) {
    const before = tickets;
    await pass(50);
    perStep.push(tickets - before);
  }
  assert.equal(tickets, 30);
  assert.ok(Math.max(...perStep) < 15, `tries in each 50 ms: ${perStep}`);
});

test('a try is under way when the person has chosen: no second one is made, and the pause after it is short', async () => {
  const { provider } = open();
  await pass(30_000);
  server = 'silent';
  for (tickets = 0; tickets === 0; ) await pass(50);
  assert.equal(sockets.length, 1);
  provider.startAfresh();
  await pass(1_000);
  assert.equal(tickets, 1);
  sockets[0].close();
  await pass(1_050);
  assert.equal(tickets, 2);
});

test('a server that takes the connection and says nothing is given up after 10 s', async () => {
  server = 'silent';
  const { statuses } = open();
  await pass(9_900);
  assert.deepEqual(statuses, ['connecting']);
  await pass(200);
  assert.deepEqual(statuses, ['connecting', 'offline']);
});

test('the editor hears of a change of the others before it is in the document', async () => {
  server = 'silent';
  const { provider } = open();
  await settle();
  const seen: string[] = [];
  const text = provider.doc.getText('t');
  provider.awareness.on(ARRIVING, () => seen.push(`arriving, the page says "${text.toString()}"`));
  provider.doc.on('update', () => seen.push(`changed, the page says "${text.toString()}"`));
  const theirs = new Y.Doc();
  theirs.getText('t').insert(0, 'new');
  const message = encoding.createEncoder();
  encoding.writeVarUint(message, 0);
  syncProtocol.writeUpdate(message, Y.encodeStateAsUpdate(theirs));
  sockets[0].dispatchEvent(new Event('open'));
  sockets[0].dispatchEvent(new MessageEvent('message', { data: encoding.toUint8Array(message).slice().buffer }));
  assert.deepEqual(seen, ['arriving, the page says ""', 'changed, the page says "new"']);
});

test('no live connection left for this person: a tab in the background asks twice, and again when it is looked at', async () => {
  server = 'full';
  screen.hidden = true;
  const { statuses } = open();
  await pass(300_000);
  assert.equal(tickets, 2);
  assert.equal(statuses.at(-1), 'offline', 'worked on over REST');
  show(false);
  await settle();
  assert.equal(tickets, 3);
  await pass(300_000);
  assert.ok(tickets > 10, `${tickets}: one that is seen goes on trying`);
});

test('a tab in the background goes on trying when something else was in the way in between', async () => {
  screen.hidden = true;
  server = 'full';
  open();
  await settle();
  server = 'refuses';
  await pass(1_000); // the second try, half a second to a second after the first
  server = 'full';
  await pass(2_000); // the third, one to two seconds after that
  assert.equal(tickets, 3);
  server = 'refuses';
  await pass(300_000);
  assert.ok(tickets > 10, `${tickets}`);
});

test('a tab that is closed while it waits to be looked at does not ask any more', async () => {
  server = 'full';
  screen.hidden = true;
  const { provider } = open();
  await pass(10_000);
  provider.destroy();
  show(false);
  await pass(10_000);
  assert.equal(tickets, 2);
});

test('too many requests: the tabs come back when the server said, one after the other, and REST does not wait for them', async () => {
  server = 'busy';
  const tabs = Array.from({ length: 30 }, open);
  await settle();
  assert.equal(tickets, 30);
  for (const { provider } of tabs) assert.equal(provider.liveFirst(), 0);
  server = 'silent';
  await pass(39_900);
  assert.equal(tickets, 30);
  await pass(2_100);
  assert.ok(tickets > 30 && tickets < 57, `${tickets - 30} of 30 within the first two of five seconds`);
  await pass(3_100);
  assert.equal(tickets, 60);
});

test('the wait the server asked for is kept once: after the next break a tab is back in seconds', async () => {
  server = 'busy';
  open();
  await settle();
  server = 'refuses';
  await pass(45_100);
  assert.ok(tickets >= 2, `${tickets}`);
  const before = tickets;
  await pass(10_000);
  assert.ok(tickets > before, 'and did not wait 40 seconds again');
});

test('the page is replaced: what the server had stored counts, except for somebody who is typing', async () => {
  server = 'silent';
  /** Types, waits, and is told to start over, with everything typed stored. Whether nothing has to be asked. */
  const replaced = async (waited: number, opts: { says?: boolean; restores?: boolean } = {}) => {
    const { provider, told } = open();
    await settle();
    provider.doc.getText('t').insert(0, 'typed');
    await pass(waited);
    if (opts.restores) void restoringHere('p', async () => {});
    const stored = Buffer.from(Y.encodeStateVector(provider.doc)).toString('base64');
    const message = { type: 'reload', reason: 'external_update', ...(opts.says !== false && { stored }) };
    sockets.at(-1)!.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
    assert.equal(told.toStartOver, 1);
    return wasStored(provider.doc);
  };
  assert.equal(await replaced(2_050), true);
  assert.equal(await replaced(1_900), false, 'typed less than two seconds before');
  assert.equal(await replaced(5_000, { says: false }), false, 'an older server says nothing');
  assert.equal(await replaced(0, { restores: true }), true, 'restored by the same person in this window');
  assert.equal(await replaced(0), false, 'and the next word is about something else');
});

test('a version is restored: what was typed goes to the server first, and the restore waits until it is there, but no longer than a second', async () => {
  server = 'silent';
  const { provider } = open();
  await settle();
  const [socket] = sockets;
  /** The server's state: 1 is its answer to the question for it, 2 an edit of somebody else. */
  const says = (kind: 1 | 2) => {
    const message = encoding.createEncoder();
    encoding.writeVarUint(message, 0);
    encoding.writeVarUint(message, kind);
    encoding.writeVarUint8Array(message, Y.encodeStateAsUpdate(new Y.Doc()));
    socket.dispatchEvent(new MessageEvent('message', { data: encoding.toUint8Array(message).slice().buffer }));
  };
  let restores = 0;
  const restore = () => restoringHere('p', async () => void (restores += 1));

  void restore();
  await settle();
  assert.equal(restores, 1, 'not live yet: there is nobody to wait for');

  socket.readyState = 1;
  socket.dispatchEvent(new Event('open'));
  says(1);
  socket.sent.length = 0;
  provider.doc.getText('t').insert(0, 'typed');
  void restore();
  await settle();
  assert.deepEqual(socket.sent.map(([, kind]) => kind), [2, 0], 'the edit at once, and the question after it');
  says(2);
  await settle();
  assert.equal(restores, 1, 'no answer yet');
  says(1);
  await settle();
  assert.equal(restores, 2);

  void restore();
  await pass(950);
  assert.equal(restores, 2);
  await pass(100);
  assert.equal(restores, 3, 'the server does not answer');

  socket.sent.length = 0;
  void restoringHere('other', async () => void (restores += 1));
  await settle();
  assert.deepEqual([restores, socket.sent.length], [4, 0], 'another page has nothing to do with it');

  const inARow = open().provider;
  assert.equal(sendsFirst.size, 2, 'the same page, open a second time');
  inARow.destroy();
  provider.doc.getText('t').insert(0, 'more');
  void restore();
  await settle();
  assert.deepEqual(socket.sent.map(([, kind]) => kind), [2, 0], 'the first one goes on sending');
  provider.destroy();
  assert.equal(sendsFirst.size, 0);
});

test('the page is replaced: what somebody else is typing does not count as typing here', async () => {
  server = 'silent';
  const { provider } = open();
  await pass(3_000);
  const theirs = new Y.Doc();
  theirs.getText('t').insert(0, 'new');
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, 0);
  syncProtocol.writeUpdate(update, Y.encodeStateAsUpdate(theirs));
  sockets[0].dispatchEvent(new Event('open'));
  sockets[0].dispatchEvent(new MessageEvent('message', { data: encoding.toUint8Array(update).slice().buffer }));
  const stored = Buffer.from(Y.encodeStateVector(theirs)).toString('base64');
  sockets[0].dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'reload', stored }) }));
  assert.equal(provider.doc.getText('t').toString(), 'new');
  assert.ok(wasStored(provider.doc));
});
