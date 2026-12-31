import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { afterEach, beforeEach, mock, test } from 'node:test';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

// The provider in Node, against a server that is a Y.Doc: the browser's window, WebSocket and sign-in are stand-ins.
class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: Uint8Array[] = [];
  constructor() {
    super();
    FakeSocket.all.push(this);
  }
  send(data: Uint8Array): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event('close'), { code }));
  }
  receive(data: string | Uint8Array): void {
    this.dispatchEvent(Object.assign(new Event('message'), { data: typeof data === 'string' ? data : new Uint8Array(data).buffer }));
  }
}
Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), { location: { protocol: 'http:', host: 'jotbury.test' } }),
  WebSocket: FakeSocket,
});
registerHooks({
  load: (url, context, next) =>
    url.endsWith('/src/api.ts') ? { format: 'module', shortCircuit: true, source: `export const getStoredToken = () => 'signed-in';` } : next(url, context),
});
const { JotburyCollabProvider, DOC_UPDATE_BATCH_MS, AWARENESS_BATCH_MS } = await import('../src/editor/collab/provider.ts');

let provider: InstanceType<typeof JotburyCollabProvider> | undefined;
beforeEach(() => {
  FakeSocket.all = [];
  mock.timers.enable({ apis: ['setTimeout'] });
  mock.method(globalThis, 'fetch', async () => Response.json({ ticket: 't', readOnly: false }));
});
afterEach(() => {
  provider?.awareness.destroy();
  provider?.destroy();
  mock.timers.reset();
  mock.restoreAll();
});
const turn = () => new Promise((resolve) => setImmediate(resolve));
const frame = (write: (e: encoding.Encoder) => void) => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0);
  write(e);
  return encoding.toUint8Array(e);
};

/** A page open in a browser, and the server's copy of it. `replaced`: what the editor was told on each connection. */
async function open(first: Y.Doc, beforeConnected: () => 'ok' | Promise<'ok' | 'reload'> = () => 'ok') {
  const doc = new Y.Doc();
  let server = first;
  const replaced: boolean[] = [];
  const started = { over: 0 };
  const told: Array<[readOnly: boolean, renewing: boolean]> = [];
  const links: boolean[] = [];
  provider = new JotburyCollabProvider({
    pageId: 'page',
    doc,
    user: { id: 'me', name: 'Me', color: '#000' },
    onStatusChange: () => undefined,
    onReadOnlyChange: (...now) => void told.push(now),
    onLinksRefused: (refused) => void links.push(refused),
    onReload: () => (started.over += 1),
    onBeforeConnected: (isReplaced) => {
      replaced.push(isReplaced);
      return beforeConnected();
    },
  });
  /** The server lets the newest connection in, and takes what it is sent when `takes`. */
  const join = async ({ takes = true } = {}) => {
    await turn();
    const socket = FakeSocket.all.at(-1)!;
    socket.dispatchEvent(new Event('open'));
    socket.receive(frame((e) => syncProtocol.writeSyncStep1(e, server)));
    socket.receive(JSON.stringify({ type: 'ready', readOnly: false }));
    await turn();
    answer(socket, takes);
    return socket;
  };
  const answer = (socket: FakeSocket, takes = true) => {
    for (const data of socket.sent.splice(0)) {
      const decoder = decoding.createDecoder(data);
      if (decoding.readVarUint(decoder) !== 0) continue;
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, 0);
      syncProtocol.readSyncMessage(decoder, e, takes ? server : new Y.Doc(), 'browser');
      if (takes && encoding.length(e) > 1) socket.receive(encoding.toUint8Array(e));
    }
  };
  /** The connection ends, and the wait before the next one is over. */
  const reconnect = async (socket: FakeSocket, code: number, { server: now = server, ...options }: { takes?: boolean; server?: Y.Doc } = {}) => {
    server = now;
    socket.close(code);
    mock.timers.tick(30_000);
    return join(options);
  };
  return { doc, replaced, started, told, links, join, answer, reconnect, type: (text: string) => doc.getText('t').insert(doc.getText('t').length, text) };
}
function pageWith(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return doc;
}
/** Somebody else writes `length` characters under the id of `browser`, from `from` on. */
function forge(server: Y.Doc, browser: Y.Doc, from: number, length: number): void {
  const e = encoding.createEncoder();
  for (const n of [1, 1, browser.clientID, from]) encoding.writeVarUint(e, n);
  encoding.writeUint8(e, 0);
  for (const n of [length, 0]) encoding.writeVarUint(e, n);
  Y.applyUpdate(server, encoding.toUint8Array(e));
}

test('a dropped connection goes on with the same document, with what was typed before, during and after', async () => {
  const server = pageWith('page');
  const page = await open(server);
  let socket = await page.join();
  page.type(' before');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  page.answer(socket);
  page.type(' lost on the way');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  socket.sent = [];
  socket.close(1006);
  page.type(' and offline');
  socket = await page.reconnect(socket, 1006);
  page.type(' after');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  page.answer(socket);
  assert.equal(server.getText('t').toString(), 'page before lost on the way and offline after');
  assert.deepEqual(page.replaced, [false, false]);
});

test('closed with 4010, somebody else holds its id: the editor is told to keep its words and start afresh', async () => {
  const page = await open(pageWith('page'));
  const socket = await page.join();
  await page.reconnect(socket, 4010);
  assert.deepEqual(page.replaced, [false, true]);
});

test('closed with 4010 before the page had arrived: it starts afresh too, the same id would be refused for ever', async () => {
  const page = await open(pageWith('page'));
  const socket = await page.join({ takes: false });
  await page.reconnect(socket, 4010);
  assert.deepEqual(page.replaced, [false, true]);
});

test('once closed with 4010 it sends nothing more under that id, however long the editor takes: that would only end the next connection', async () => {
  let saved: (result: 'reload') => void = () => undefined;
  let slow = false;
  const page = await open(pageWith('page'), () => (slow ? new Promise((resolve) => (saved = resolve)) : 'ok'));
  let socket = await page.join();
  slow = true;
  socket = await page.reconnect(socket, 4010);
  provider!.awareness.setLocalStateField('user', { name: 'Me' });
  page.type(' typed');
  mock.timers.tick(AWARENESS_BATCH_MS);
  saved('reload');
  await turn();
  assert.equal(page.started.over, 1);
  assert.equal(socket.readyState, 3);
  assert.deepEqual(socket.sent, []);
});

for (const [why, code] of [['its id is taken', 4010], ['the server has another document for the page', 1006]] as const) {
  test(`a document that cannot go on never joins again, whatever the editor says: ${why}`, async () => {
    const server = pageWith('page');
    const page = await open(server);
    const socket = await page.join();
    page.type(' typed');
    const now = code === 4010 ? server : pageWith('page');
    await page.reconnect(socket, code, { server: now });
    assert.deepEqual(page.replaced, [false, true]);
    assert.equal(page.started.over, 1);
    assert.equal(now.getText('t').toString(), 'page');
  });
}

for (const next of ['none', 'a new one'] as const) {
  test(`the connection is lost while the editor makes ready for a new document, and there is ${next}: the new document is asked for all the same, once`, async () => {
    const answers: Array<(answer: 'reload') => void> = [];
    const page = await open(pageWith('page'), () => new Promise<'reload'>((resolve) => answers.push(resolve)));
    const socket = await page.join();
    if (next === 'none') socket.close(1006);
    else await page.reconnect(socket, 1006);
    assert.equal(page.started.over, 0);
    answers[0]('reload');
    await turn();
    assert.equal(page.started.over, 1);
    assert.equal(FakeSocket.all.at(-1)!.readyState, 3, 'no connection is left with the old document');
    provider!.destroy();
    answers[1]?.('reload');
    await turn();
    assert.equal(page.started.over, 1);
  });
}

test('the server has more under its id than it ever sent: somebody else wrote that while it was away', async () => {
  const server = pageWith('page');
  const page = await open(server);
  const socket = await page.join();
  page.type(' sent');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  page.answer(socket);
  socket.close(1006);
  page.type(' typed offline');
  forge(server, page.doc, ' sent'.length, 3);
  await page.reconnect(socket, 1006);
  assert.deepEqual(page.replaced, [false, true]);
});

test('what it sends in answer to the server counts as sent', async () => {
  const server = pageWith('page');
  const page = await open(server);
  let socket = await page.join();
  socket.close(1006);
  page.type(' typed offline');
  socket = await page.reconnect(socket, 1006);
  assert.equal(server.getText('t').toString(), 'page typed offline');
  await page.reconnect(socket, 1006);
  assert.deepEqual(page.replaced, [false, false, false]);
});

for (const [how, breakIt] of [
  ['is closing', (socket: FakeSocket) => void (socket.readyState = 2)],
  ['fails', (socket: FakeSocket) => void (socket.send = () => assert.fail('no network'))],
] as const) {
  test(`typed while the connection ${how}, before the browser has noticed: that does not count as sent`, async () => {
    const server = pageWith('page');
    const page = await open(server);
    const socket = await page.join();
    breakIt(socket);
    page.type(' typed');
    mock.timers.tick(DOC_UPDATE_BATCH_MS);
    forge(server, page.doc, 0, 3);
    await page.reconnect(socket, 1006);
    assert.deepEqual(page.replaced, [false, true]);
  });
}

test('it names the id it joined with, also when Yjs has given its document another one', async () => {
  const server = pageWith('page');
  const page = await open(server);
  const socket = await page.join();
  const joinedAs = page.doc.clientID;
  page.doc.clientID = joinedAs + 1;
  socket.close(1006);
  mock.timers.tick(30_000);
  await turn();
  const next = FakeSocket.all.at(-1)!;
  next.receive(frame((e) => syncProtocol.writeSyncStep1(e, server)));
  next.receive(JSON.stringify({ type: 'ready', readOnly: false }));
  await turn();
  const named = next.sent.map((data) => decoding.createDecoder(data)).filter((d) => decoding.readVarUint(d) === 1);
  const states = new awarenessProtocol.Awareness(new Y.Doc());
  for (const d of named) awarenessProtocol.applyAwarenessUpdate(states, decoding.readVarUint8Array(d), 'test');
  const ids = [...states.getStates().keys()];
  states.destroy();
  assert.ok(ids.includes(joinedAs));
});

test('a letter typed after the server said "read only", before the editor has stopped: the server still gets it', async () => {
  const server = pageWith('page');
  const page = await open(server);
  const socket = await page.join();
  page.type(' one');
  socket.receive(JSON.stringify({ type: 'readOnly', readOnly: true }));
  page.type(' two');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  page.answer(socket);
  assert.equal(server.getText('t').toString(), 'page one two');
});

test('the editor hears whether the page is read-only for good, or only until it has its new document', async () => {
  const page = await open(pageWith('page'));
  const socket = await page.join();
  assert.deepEqual(page.told.splice(0), [[false, false], [false, false]], 'with the ticket, and once the server lets the browser in');
  for (const [message, now] of [
    [{ type: 'readOnly', readOnly: true, renewing: true }, [true, true]],
    [{ type: 'readOnly', readOnly: true, renewing: false }, [true, false]],
    [{ type: 'readOnly', readOnly: true }, [true, false]], // a server from before 2026-12-23
    [{ type: 'ready', readOnly: true, renewing: true }, [true, true]],
  ] as const) {
    socket.receive(JSON.stringify(message));
    assert.deepEqual(page.told.splice(0), [now]);
  }
});

test('the editor hears with the rights whether the page takes links, also from a server that says nothing of it', async () => {
  const page = await open(pageWith('page'));
  const socket = await page.join();
  assert.deepEqual(page.links.splice(0), [false]);
  for (const [message, refused] of [
    [{ type: 'readOnly', readOnly: false, linksRefused: true }, true],
    [{ type: 'readOnly', readOnly: false }, false],
    [{ type: 'ready', readOnly: false, linksRefused: true }, true],
    [{ type: 'ready', readOnly: false, linksRefused: 'yes' }, false],
  ] as const) {
    socket.receive(JSON.stringify(message));
    assert.deepEqual(page.links.splice(0), [refused]);
  }
  socket.receive(JSON.stringify({ type: 'degraded', degraded: false }));
  assert.deepEqual(page.links, [], 'other messages say nothing of it');
});

test('somebody who joins while the page is getting its new document sends their edits: they may write, and the server takes them until then', async () => {
  const server = pageWith('page');
  const page = await open(server);
  await turn();
  const socket = FakeSocket.all.at(-1)!;
  socket.receive(frame((e) => syncProtocol.writeSyncStep1(e, server)));
  socket.receive(JSON.stringify({ type: 'ready', readOnly: true, renewing: true }));
  await turn();
  page.answer(socket);
  page.type(' a writer');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  page.answer(socket);
  assert.equal(server.getText('t').toString(), 'page a writer');
});

test('somebody who may only read sends nothing of the document, until they may write', async () => {
  const server = pageWith('page');
  const page = await open(server);
  await turn();
  const socket = FakeSocket.all.at(-1)!;
  socket.receive(frame((e) => syncProtocol.writeSyncStep1(e, server)));
  socket.receive(JSON.stringify({ type: 'ready', readOnly: true }));
  await turn();
  page.answer(socket);
  page.type(' a reader');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  assert.deepEqual(socket.sent, []);
  socket.receive(JSON.stringify({ type: 'readOnly', readOnly: false }));
  page.type(' a writer');
  mock.timers.tick(DOC_UPDATE_BATCH_MS);
  assert.equal(socket.sent.length, 1);
});
