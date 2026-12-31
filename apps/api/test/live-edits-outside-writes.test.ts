// Words typed live are in the room at once, but in the page's doc block only after a pause. Every write of that block from
// outside the room (web save, REST v1, MCP, restore, delete, suggestion, inbound hook, public share link, guest save) must
// save them first: a write that names an old version is refused (409), any other leaves them in the page history.
// Real sockets, real database; the typist never pauses, so nothing is saved by the room's own timer.

import { test as nodeTest, before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../src/app.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { closeAllCollabRooms, flushRoomState, getRoomClientCount, getRoomForTest, invalidateActiveRoom, MSG_SYNC, othersLive, readLiveState, recheckPageCollabClients, revokeUserOnPage, setCollabWriterForTest } from '../src/collab/rooms.ts';
import {
  CollabFlushError,
  dropPendingInvalidations,
  LiveEditsNotSavedError,
  type LiveState,
  liveState,
  registerLiveStateReader,
  registerOthersLiveReader,
  registerRoomFlusher,
  refuseIfOthersLive,
  replaceLiveDoc,
  replacementEnd,
  savingLiveEditsFirst,
} from '../src/collab/invalidate.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { flushMailJobs } from '../src/mail/notify.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { startFakeSmtp } from './fake-smtp.ts';
import { loadEditorSchema, REQUIRED_ATTRS } from './helpers/editor-schema.ts';
import { type Actor, type App, SUPER_CFG, addMember, auth, createPage, inviteNewGuest, paragraph, registerActor, writeDoc } from './guests-helpers.ts';
import { withoutFunction } from './helpers/without-function.ts';

process.env.JOTBURY_GUESTS = '1';
process.env.WEBHOOK_SECRET_KEY ??= crypto.randomBytes(32).toString('base64');

const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { timeout: 60_000 }, fn);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let app: App;
let superC: pg.Client;
let baseWsUrl = '';
let owner: Actor;
let mate: Actor;
let viewer: Actor;
let stranger: Actor;
let rest = '';
let mcp = '';

interface Client {
  ws: WebSocket;
  doc: Y.Doc;
  control: string[];
  /** What each "start over" said about how far this document is stored; undefined when it said nothing. */
  reloads: Array<string | undefined>;
  closed: Promise<void>;
}

async function connect(pageId: string, actor: Actor): Promise<Client> {
  const res = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(actor.token), payload: { pageId } });
  assert.equal(res.statusCode, 200, res.body);
  const { ticket } = JSON.parse(res.body) as { ticket: string };
  const doc = new Y.Doc();
  const control: string[] = [];
  const reloads: Array<string | undefined> = [];
  const ws = new WebSocket(`${baseWsUrl}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
    headers: { origin: baseWsUrl.replace(/^ws:/, 'http:') },
  });
  ws.binaryType = 'arraybuffer';
  const send = (enc: encoding.Encoder) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(encoding.toUint8Array(enc));
  };
  const closed = new Promise<void>((r) => ws.on('close', () => r()));
  const synced = new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('close', (code: number, reason: Buffer) => reject(new Error(`closed before it was synced: ${code} ${reason}`)));
    ws.on('open', () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, doc);
      send(enc);
    });
    ws.on('message', (raw: Buffer | ArrayBuffer, isBinary: boolean) => {
      if (!isBinary) {
        const msg = JSON.parse(raw.toString()) as { type: string; stored?: string };
        control.push(msg.type);
        if (msg.type === 'reload') reloads.push(msg.stored);
        return;
      }
      const decoder = decoding.createDecoder(new Uint8Array(raw as ArrayBuffer));
      if (decoding.readVarUint(decoder) !== MSG_SYNC) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      const kind = syncProtocol.readSyncMessage(decoder, enc, doc, 'remote');
      if (encoding.length(enc) > 1) send(enc);
      if (kind === syncProtocol.messageYjsSyncStep2) resolve();
    });
  });
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    syncProtocol.writeUpdate(enc, update);
    send(enc);
  });
  await synced;
  return { ws, doc, control, reloads, closed };
}

const wordsIn = (text: string) => new Set(text.match(/live\d+x/g) ?? []);
let counter = 0;

function type(c: Client): string {
  const word = `live${(counter += 1)}x`;
  const frag = c.doc.getXmlFragment('default');
  c.doc.transact(() => {
    const para = new Y.XmlElement('paragraph');
    frag.insert(frag.length, [para]);
    const t = new Y.XmlText();
    para.insert(0, [t]);
    t.insert(0, word);
  });
  return word;
}

/** Two people on the page: `a` types without a pause, `b` only looks. What `b` has seen is what the server accepted. */
interface Live {
  a: Client;
  b: Client;
  seen: () => Set<string>;
  stop: () => void;
}
const open: Live[] = [];

async function live(pageId: string, typist: Actor = owner, reader: Actor = mate): Promise<Live> {
  const a = await connect(pageId, typist);
  const b = await connect(pageId, reader);
  const timer = setInterval(() => type(a), 40); // the server disconnects who sends more than 30 messages in a second
  const l: Live = { a, b, seen: () => wordsIn(b.doc.getXmlFragment('default').toString()), stop: () => clearInterval(timer) };
  open.push(l);
  while (l.seen().size < 10) await sleep(10);
  return l;
}

/** Waits until the server has dealt with everything these browsers have sent so far, their answers to the first sync
 *  included: stored it, refused it, or put it aside after a failure. */
async function settled(pageId: string, ...clients: Client[]): Promise<LiveState> {
  for (const { ws } of clients) {
    assert.equal(ws.readyState, WebSocket.OPEN);
    const pong = new Promise((resolve) => ws.once('pong', resolve));
    ws.ping();
    await pong; // comes after what was sent before the ping has been received
  }
  for (;;) {
    const room = getRoomForTest(pageId) as never as { batchTimer: unknown; batchRunning: boolean; pendingBatch: unknown[] } | null;
    if (!room || room.batchTimer || (!room.batchRunning && room.pendingBatch.length === 0)) return liveState(pageId);
    await sleep(1);
  }
}

async function docBlock(pageId: string): Promise<{ id: string; version: number; content: string } | undefined> {
  const r = await superC.query(
    `SELECT id, version, content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL ORDER BY position LIMIT 1`,
    [pageId],
  );
  return r.rows[0] as { id: string; version: number; content: string } | undefined;
}

async function history(pageId: string): Promise<string[]> {
  const r = await superC.query(`SELECT content::text AS c FROM page_versions WHERE page_id = $1 ORDER BY created_at`, [pageId]);
  return r.rows.map((x: { c: string }) => x.c);
}

async function hasStoredState(pageId: string): Promise<boolean> {
  return (await superC.query(`SELECT 1 FROM page_ydocs WHERE page_id = $1`, [pageId])).rowCount === 1;
}

/** Every live word the server accepted is in the page or in its history. */
async function assertNothingLost(pageId: string, l: Live): Promise<void> {
  const kept = wordsIn(`${(await docBlock(pageId))?.content} ${(await history(pageId)).join(' ')}`);
  const lost = [...l.seen()].filter((w) => !kept.has(w));
  assert.ok(l.seen().size >= 10);
  assert.deepEqual(lost, [], `${lost.length} of ${l.seen().size} live words lost`);
}

async function page(title: string, doc: unknown = paragraph('before')): Promise<{ id: string; block: string; version: number }> {
  const id = await createPage(app, owner, title, { visibility: 'workspace' });
  const b = await writeDoc(app, owner, id, doc);
  // Written a while ago: live words are joined to an entry of the last five minutes, whoever wrote that one.
  await superC.query(`UPDATE page_versions SET created_at = created_at - interval '10 minutes' WHERE page_id = $1`, [id]);
  return { id, block: b.id, version: b.version };
}

interface Answer {
  status: number;
  body: string;
}
async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, token: string | null, payload?: object): Promise<Answer> {
  const res = await app.inject({ method, url, ...(token ? { headers: auth(token) } : {}), ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body };
}

async function mcpCall(name: string, args: object): Promise<Answer> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { ...auth(mcp), accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  assert.equal(res.statusCode, 200, res.body);
  const raw = res.body.trim().startsWith('{') ? res.body : res.body.split('\n').filter((x) => x.startsWith('data:')).pop()!.slice(5);
  const { result } = JSON.parse(raw) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const text = result.content[0].text;
  if (!result.isError) return { status: 200, body: text };
  return { status: /could not be saved yet/.test(text) ? 503 : /conflict/.test(text) ? 409 : 500, body: text };
}

const sharePage = async (pageId: string, permission: 'view' | 'edit') => {
  const res = await call('POST', `/pages/${pageId}/share`, owner.token, { permission });
  assert.equal(res.status, 200, res.body);
  return (JSON.parse(res.body) as { token: string }).token;
};

async function connection(level: 'suggest' | 'edit'): Promise<{ id: string; token: string; signingSecret: string }> {
  const res = await call('POST', `/workspaces/${owner.workspaceId}/connections`, owner.token, {
    kind: 'custom', name: `live-${level}`, level, scope: 'workspace',
  });
  assert.equal(res.status, 201, res.body);
  return JSON.parse(res.body) as { id: string; token: string; signingSecret: string };
}

const outside = paragraph('from outside');
const down = async () => Promise.reject(new Error('connect ECONNREFUSED'));

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  baseWsUrl = addr.replace(/^http:/, 'ws:');
  owner = await registerActor(app, 'live-owner');
  mate = await registerActor(app, 'live-mate');
  viewer = await registerActor(app, 'live-viewer');
  stranger = await registerActor(app, 'live-stranger');
  await addMember(app, owner, mate, 'editor');
  await addMember(app, owner, viewer, 'viewer');
  const tok = async (scopes: string[]) => {
    const res = await call('POST', `/workspaces/${owner.workspaceId}/tokens`, owner.token, { name: 'live', scopes });
    return (JSON.parse(res.body) as { token: string }).token;
  };
  rest = await tok(['pages:read', 'blocks:read', 'blocks:write']);
  mcp = await tok(['blocks:write']);
});

afterEach(async () => {
  setCollabWriterForTest(null);
  registerLiveStateReader(readLiveState);
  for (const l of open.splice(0)) {
    l.stop();
    l.a.ws.close();
    l.b.ws.close();
  }
  await closeAllCollabRooms();
});

after(async () => {
  clearCollabTicketState();
  await app.close();
  await superC.end();
});

// ---------------------------------------------------------------------------------------------------------------------
// A write that names an old version: refused, nobody is interrupted.
// ---------------------------------------------------------------------------------------------------------------------

type Page = Awaited<ReturnType<typeof page>>;
const versioned: Record<string, (p: Page) => Promise<Answer>> = {
  'web save': (p) => call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), baseVersion: p.version }),
  'web type change': (p) => call('PATCH', `/blocks/${p.block}`, owner.token, { type: 'text', baseVersion: p.version }),
  'REST PUT content': (p) => call('PUT', `/v1/pages/${p.id}/content`, rest, { document: outside, baseVersion: p.version }),
  'REST PATCH content': (p) =>
    call('PATCH', `/v1/pages/${p.id}/content`, rest, { op: 'insert_after', content: outside.content, baseVersion: p.version }),
  'MCP edit_page_section': (p) => mcpCall('edit_page_section', { pageId: p.id, op: 'insert_after', text: 'from outside', baseVersion: p.version }),
};
for (const [name, write] of Object.entries(versioned)) {
  test(`${name} with the version from before the live edits: 409, both people keep writing, nothing is lost`, async () => {
    const p = await page(`409 ${name}`);
    const l = await live(p.id);
    const res = await write(p);
    assert.equal(res.status, 409, res.body);
    const block = await docBlock(p.id);
    assert.ok(block!.version > p.version, 'the live edits were saved');
    assert.doesNotMatch(block!.content, /from outside/);
    const atAnswer = l.seen().size;
    while (l.seen().size < atAnswer + 5) await sleep(10);
    assert.deepEqual([...l.a.control, ...l.b.control].filter((t) => t === 'reload'), []);
    l.stop();
    await closeAllCollabRooms(); // a shutdown saves what is left
    await assertNothingLost(p.id, l);
  });
}

test('a first document posted onto a page whose first words are being typed live: 409, not a second document nobody sees', async () => {
  const id = await createPage(app, owner, 'No document yet', { visibility: 'workspace' });
  const l = await live(id);
  const res = await call('POST', '/blocks', owner.token, { pageId: id, type: 'doc', content: JSON.stringify(outside) });
  assert.equal(res.status, 409, res.body);
  assert.equal((JSON.parse(res.body) as { currentVersion: number }).currentVersion, (await docBlock(id))!.version);
  const docs = await superC.query(`SELECT 1 FROM blocks WHERE page_id = $1 AND type = 'doc'`, [id]);
  assert.equal(docs.rowCount, 1);
  l.stop();
  await closeAllCollabRooms();
  await assertNothingLost(id, l);
});

test('two first documents posted at the same moment onto a page that nobody has open: one is stored, the other one is a 409', async () => {
  for (let round = 0; round < 5; round++) {
    const id = await createPage(app, owner, 'No document yet', { visibility: 'workspace' });
    const post = ({ token }: Actor, text: string) =>
      call('POST', '/blocks', token, { pageId: id, type: 'doc', content: JSON.stringify(paragraph(text)) });
    const answers = await Promise.all([post(owner, 'by the owner'), post(mate, 'by the mate')]);
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409], answers.map((r) => r.body).join());
    const docs = await superC.query(`SELECT version, content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [id]);
    assert.equal(docs.rowCount, 1);
    assert.match(docs.rows[0].content, answers[0].status === 200 ? /by the owner/ : /by the mate/);
    const refused = answers.find((r) => r.status === 409)!;
    assert.equal((JSON.parse(refused.body) as { currentVersion: number }).currentVersion, docs.rows[0].version);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// A write without a version check: it goes through, the live words are in the history.
// ---------------------------------------------------------------------------------------------------------------------

const forced: Record<string, { write: (p: Page) => Promise<Answer>; keepsText?: boolean; ok?: number }> = {
  'forced web save by the typist': {
    write: (p) => call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), force: true }),
  },
  'forced web save by someone else': {
    write: (p) => call('PATCH', `/blocks/${p.block}`, mate.token, { content: JSON.stringify(outside), force: true }),
  },
  'type change': { write: (p) => call('PATCH', `/blocks/${p.block}`, owner.token, { type: 'text' }) },
  delete: { write: (p) => call('DELETE', `/blocks/${p.block}`, owner.token) },
  'REST PUT content': { write: (p) => call('PUT', `/v1/pages/${p.id}/content`, rest, { document: outside }) },
  'REST PATCH content': {
    write: (p) => call('PATCH', `/v1/pages/${p.id}/content`, rest, { op: 'insert_after', content: outside.content }),
    keepsText: true,
  },
  'MCP append_to_page': { write: (p) => mcpCall('append_to_page', { pageId: p.id, text: 'from outside' }), keepsText: true },
  'MCP edit_page_section': {
    write: (p) => mcpCall('edit_page_section', { pageId: p.id, op: 'insert_after', text: 'from outside' }),
    keepsText: true,
  },
  restore: {
    write: async (p) => {
      const list = JSON.parse((await call('GET', `/pages/${p.id}/versions`, owner.token)).body) as { items: Array<{ id: string }> };
      return call('POST', `/pages/${p.id}/versions/${list.items.at(-1)!.id}/restore`, owner.token);
    },
  },
  'accepted suggestion': {
    write: async (p) => {
      const conn = await connection('suggest');
      const sug = await call('POST', `/v1/pages/${p.id}/suggestions`, conn.token, { document: outside, summary: 'x' });
      assert.equal(sug.status, 201, sug.body);
      const { suggestion } = JSON.parse(sug.body) as { suggestion: { id: string } };
      return call('POST', `/suggestions/${suggestion.id}/accept`, owner.token);
    },
  },
  'inbound hook': {
    write: async (p) => {
      const conn = await connection('edit');
      const body = JSON.stringify({ action: 'append', pageId: p.id, document: outside });
      const ts = String(Math.floor(Date.now() / 1000));
      const res = await app.inject({
        method: 'POST',
        url: `/hooks/${conn.id}`,
        headers: {
          'content-type': 'application/json',
          'x-jotbury-signature': signWebhookPayload(conn.signingSecret, ts, body),
          'x-jotbury-timestamp': ts,
          'x-jotbury-delivery': crypto.randomUUID(),
        },
        payload: body,
      });
      return { status: res.statusCode, body: res.body };
    },
    keepsText: true,
  },
  'edit through a public share link': {
    write: async (p) =>
      call('POST', `/share/${await sharePage(p.id, 'edit')}/blocks`, null, {
        blockId: p.block, position: 'V', type: 'doc', content: JSON.stringify(outside),
      }),
  },
  'delete through a public share link': {
    write: async (p) => call('DELETE', `/share/${await sharePage(p.id, 'edit')}/blocks/${p.block}`, null),
  },
};
for (const [name, { write, keepsText }] of Object.entries(forced)) {
  test(`${name}, without a version: written, and no live word is lost`, async () => {
    const p = await page(`Forced ${name}`);
    // Written a while ago: what the same person types within five minutes would join this entry, and restoring it would be no restoring.
    await superC.query(`UPDATE page_versions SET created_at = created_at - interval '10 minutes' WHERE page_id = $1`, [p.id]);
    const l = await live(p.id);
    const res = await write(p);
    assert.equal(res.status, 200, res.body);
    if (name.includes('share link')) assert.doesNotMatch(res.body, /live\d/, 'a stranger is not shown what others were typing');
    await Promise.all([l.a.closed, l.b.closed]);
    l.stop();
    assert.ok(l.a.control.includes('reload') && l.b.control.includes('reload'));
    const now = await docBlock(p.id);
    if (keepsText) for (const w of l.seen()) assert.ok(now!.content.includes(w), `${w} is still in the page`);
    else assert.doesNotMatch(now?.content ?? '', /live\d/);
    await assertNothingLost(p.id, l);
    // Whoever opens the page again gets the document as written, not the live state from before.
    const again = await connect(p.id, owner);
    assert.deepEqual(wordsIn(again.doc.getXmlFragment('default').toString()), wordsIn(now?.content ?? ''));
    again.ws.close();
    await again.closed;
  });
}

/**
 * A page written a moment ago with a word typed live on it, and a restore of its newest version by `mate`. The word is saved
 * when the restore has read the version and starts again, and is joined to that very version. `meanwhile` runs right before.
 */
async function restoreNewest(title: string, meanwhile: () => Promise<unknown> = async () => undefined) {
  const id = await createPage(app, owner, title, { visibility: 'workspace' });
  await writeDoc(app, owner, id, paragraph('as it was chosen'));
  const a = await connect(id, owner);
  const b = await connect(id, mate);
  const l: Live = { a, b, seen: () => wordsIn(b.doc.getXmlFragment('default').toString()), stop: () => undefined };
  open.push(l);
  let versionRead = () => {};
  const read = new Promise<void>((resolve) => (versionRead = resolve));
  setCollabWriterForTest({
    materializeDoc: async (actor, pageId, content, version) => {
      await read;
      await meanwhile();
      return materializeDocBlock(actor, pageId, content, version);
    },
  });
  const word = type(a);
  while (!l.seen().has(word)) await sleep(2);
  const [newest] = (JSON.parse((await call('GET', `/pages/${id}/versions`, mate.token)).body) as { items: Array<{ id: string }> }).items;
  registerLiveStateReader((pageId) => {
    if (pageId === id) versionRead(); // asked after the version was read, and only by a write
    return readLiveState(pageId);
  });
  const res = await call('POST', `/pages/${id}/versions/${newest.id}/restore`, mate.token);
  const versions = await superC.query('SELECT id, reason, content::text AS content FROM page_versions WHERE page_id = $1 ORDER BY created_at', [id]);
  return { id, word, res, chosen: newest.id, versions: versions.rows as Array<{ id: string; reason: string; content: string }>, closed: a.closed };
}

test('the newest version is restored while a word typed live is not saved: what was chosen is on the page and in the history, and so is the word', async () => {
  const { id, word, res, chosen, versions, closed } = await restoreNewest('Restore the newest');
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(versions.map((v) => [v.reason, v.content.includes('as it was chosen'), v.content.includes(word)]), [
    ['edit', true, true],
    ['restore', true, false],
  ]);
  assert.equal(versions[0].id, chosen, 'the word was joined to the version that was chosen');
  const { content } = (await docBlock(id))!;
  assert.match(content, /as it was chosen/);
  assert.ok(!content.includes(word));
  await closed;
  const again = await connect(id, owner);
  assert.deepEqual([...wordsIn(again.doc.getXmlFragment('default').toString())], []);
  again.ws.close();
  await again.closed;
});

test('the right to write is taken away while a restore waits for live words to be saved: it is refused', async () => {
  const role = (to: string) =>
    superC.query('UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3', [to, owner.workspaceId, mate.userId]);
  try {
    const { id, word, res, versions } = await restoreNewest('Restore, no longer allowed', () => role('viewer'));
    assert.equal(res.status, 403, res.body);
    assert.deepEqual(versions.map((v) => v.reason), ['edit']);
    assert.ok((await docBlock(id))!.content.includes(word));
  } finally {
    await role('editor');
  }
});

test('live words stay in the history when a share link replaces or deletes them and the same people then type or save on', async () => {
  for (const name of ['edit through a public share link', 'delete through a public share link']) {
    const p = await page(`Afterwards ${name}`);
    const l = await live(p.id);
    assert.equal((await forced[name].write(p)).status, 200);
    await l.b.closed;
    l.stop();
    const next = await live(p.id);
    next.stop();
    await settled(p.id, next.a);
    const saved = JSON.parse((await call('GET', `/pages/${p.id}/blocks`, owner.token)).body) as Array<{ id: string; type: string }>;
    await assertNothingLost(p.id, l);
    await assertNothingLost(p.id, next);
    const block = saved.find((b) => b.type === 'doc')!.id;
    assert.equal((await call('PATCH', `/blocks/${block}`, owner.token, { content: JSON.stringify(outside), force: true })).status, 200);
    assert.equal((await call('PATCH', `/blocks/${block}`, owner.token, { content: JSON.stringify(paragraph('again')), force: true })).status, 200);
    await assertNothingLost(p.id, l);
    await assertNothingLost(p.id, next);
  }
});

test('REST PUT onto a page whose first words are being typed live replaces them, and the history has them', async () => {
  const id = await createPage(app, owner, 'PUT, no document yet', { visibility: 'workspace' });
  const l = await live(id);
  const res = await call('PUT', `/v1/pages/${id}/content`, rest, { document: outside });
  assert.equal(res.status, 200, res.body);
  await l.b.closed;
  l.stop();
  assert.match((await docBlock(id))!.content, /from outside/);
  await assertNothingLost(id, l);
});

// ---------------------------------------------------------------------------------------------------------------------
// "Start over" says how far the document was stored. Whoever holds no more than that is asked nothing, so it must be true.
// ---------------------------------------------------------------------------------------------------------------------

/** Whether every edit in this browser's document is in what the server said it had stored. */
function covers(stored: string | undefined, doc: Y.Doc): boolean {
  assert.ok(stored !== undefined, 'the server has said what is stored');
  const upTo = Y.decodeStateVector(Buffer.from(stored, 'base64'));
  return [...Y.decodeStateVector(Y.encodeStateVector(doc))].every(([author, edits]) => (upTo.get(author) ?? 0) >= edits);
}

/** Two people on a page: `a` has typed three words, and all of them are stored. */
async function typedAndStored(title: string): Promise<{ p: Page; a: Client; b: Client; words: string[] }> {
  const p = await page(title);
  const a = await connect(p.id, owner);
  const b = await connect(p.id, mate);
  const words = [type(a), type(a), type(a)];
  while (!wordsIn(b.doc.getXmlFragment('default').toString()).has(words[2])) await sleep(2);
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id);
  p.version = (await docBlock(p.id))!.version;
  return { p, a, b, words };
}

const writers: Record<string, (p: Page) => Promise<Answer>> = Object.fromEntries([
  ...Object.entries(forced).map(([name, { write }]) => [name, write]),
  ...Object.entries(versioned).map(([name, write]) => [`${name} with the version just read`, write]),
]);
for (const [name, write] of Object.entries(writers)) {
  test(`${name}: everybody is told that all they have is stored, and it is in the page history, also after the next writes`, async () => {
    const { p, a, b, words } = await typedAndStored(`Told, ${name}`);
    const res = await write(p);
    assert.equal(res.status, 200, res.body);
    await Promise.all([a.closed, b.closed]);
    for (const c of [a, b]) {
      assert.equal(c.reloads.length, 1);
      assert.ok(covers(c.reloads[0], c.doc));
    }
    const missing = async () => {
      const entries = await history(p.id);
      return words.filter((word) => !entries.some((entry) => entry.includes(word)));
    };
    assert.deepEqual(await missing(), [], 'right after the write');
    // Within five minutes the same people go on typing, and the same job writes again, twice: that joins entries.
    for (const again of [1, 2]) {
      const next = await connect(p.id, owner);
      type(next);
      await settled(p.id, next);
      while (liveState(p.id) !== 'saved') await flushRoomState(p.id);
      assert.equal((await call('PUT', `/v1/pages/${p.id}/content`, rest, { document: paragraph(`again ${again}`) })).status, 200);
      await next.closed;
      assert.ok(covers(next.reloads[0], next.doc));
    }
    assert.deepEqual(await missing(), [], 'after the next writes');
  });
}

test('a word that was still on its way when the page was replaced: its writer is told what is stored, and the word is not in that', async () => {
  const { p, a, b, words } = await typedAndStored('Told, one word late');
  await withIdentity(owner.userId, async (tx) => {
    await replaceLiveDoc(p.id, tx);
    type(a);
    while (liveState(p.id) !== 'arriving') await sleep(1);
    await tx.block.update({ where: { id: p.block }, data: { content: JSON.stringify(outside), version: { increment: 1 } } });
  });
  await Promise.all([a.closed, b.closed]);
  assert.equal(covers(a.reloads[0], a.doc), false);
  assert.ok(covers(b.reloads[0], b.doc), 'the other person has nothing that is not stored');
  const entries = (await history(p.id)).join(' ');
  assert.deepEqual(words.filter((word) => !entries.includes(word)), []);
});

test('the page was replaced by another process and somebody types on: they are asked about that word, and nobody about what was stored', async () => {
  const { p, a, b, words } = await typedAndStored('Told, replaced by another process');
  await superC.query(`UPDATE blocks SET content = $2, version = version + 1 WHERE id = $1`, [p.block, JSON.stringify(outside)]);
  type(a);
  await Promise.all([a.closed, b.closed]);
  assert.equal(covers(a.reloads[0], a.doc), false);
  assert.ok(covers(b.reloads[0], b.doc));
  const entries = (await history(p.id)).join(' ');
  assert.deepEqual(words.filter((word) => !entries.includes(word)), []);
});

test('a page that was opened and not typed on is replaced: everything on it is stored', async () => {
  const p = await page('Told, not typed on');
  const a = await connect(p.id, owner);
  assert.equal((await forced['REST PUT content'].write(p)).status, 200);
  await a.closed;
  assert.ok(covers(a.reloads[0], a.doc));
  assert.match((await history(p.id)).join(' '), /before/);
});

test('nothing is said about what is stored when the words are not, or when the room holds something else than the page', async () => {
  const cases: Record<string, (room: { poisoned: boolean; lockedReason: string | null }) => void> = {
    'closed for invalid content': (room) => (room.poisoned = true),
    'serves an empty document in place of one it cannot read': (room) => (room.lockedReason = 'invalid'),
    'not stored': () => undefined,
  };
  for (const [name, change] of Object.entries(cases)) {
    const { p, a, b } = await typedAndStored(`Not told, ${name}`);
    if (name === 'not stored') {
      setCollabWriterForTest({ materializeDoc: down });
      type(a);
      await settled(p.id, a);
      assert.equal(liveState(p.id), 'unsaved');
    }
    change(getRoomForTest(p.id) as never);
    invalidateActiveRoom(p.id);
    await Promise.all([a.closed, b.closed]);
    assert.deepEqual([a.reloads, b.reloads], [[undefined], [undefined]], name);
    setCollabWriterForTest(null);
  }
});

test('somebody who only loses their access is told nothing about what is stored: their page is not replaced', async () => {
  const { p, b } = await typedAndStored('Access taken away');
  revokeUserOnPage(p.id, mate.userId);
  await b.closed;
  assert.deepEqual(b.reloads, [undefined]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The live edits cannot be saved: the write is refused too, and nothing is deleted.
// ---------------------------------------------------------------------------------------------------------------------

test('when the live edits cannot be saved, every write answers 503, changes nothing and works once saving does', async () => {
  const p = await page('Saving fails');
  const token = await sharePage(p.id, 'edit');
  const list = JSON.parse((await call('GET', `/pages/${p.id}/versions`, owner.token)).body) as { items: Array<{ id: string }> };
  const l = await live(p.id);
  let tries = 0;
  setCollabWriterForTest({
    materializeDoc: async () => {
      tries += 1;
      throw new Error('projector down');
    },
  });
  const before = JSON.stringify([await docBlock(p.id), await history(p.id)]);
  const save = (extra: object) => call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), ...extra });
  const writes: Array<[string, () => Promise<Answer>]> = [
    ['save', () => save({ baseVersion: p.version })],
    ['forced save', () => save({ force: true })],
    ['delete', forced.delete.write.bind(null, p)],
    ['restore', () => call('POST', `/pages/${p.id}/versions/${list.items.at(-1)!.id}/restore`, owner.token)],
    ['REST PUT', () => forced['REST PUT content'].write(p)],
    ['REST PATCH', () => forced['REST PATCH content'].write(p)],
    ['MCP section', () => forced['MCP edit_page_section'].write(p)],
    ['MCP append', () => forced['MCP append_to_page'].write(p)],
    ['suggestion', () => forced['accepted suggestion'].write(p)],
    ['hook', () => forced['inbound hook'].write(p)],
    ['share edit', () => call('POST', `/share/${token}/blocks`, null, { blockId: p.block, position: 'V', type: 'doc', content: JSON.stringify(outside) })],
    ['share delete', () => call('DELETE', `/share/${token}/blocks/${p.block}`, null)],
  ];
  for (const [name, write] of writes) {
    const triesBefore = tries;
    const res = await write();
    assert.equal(res.status, 503, `${name}: ${res.body}`);
    if (name.startsWith('share')) assert.equal(res.body, '{"error":"nothing was changed; try again in a moment"}');
    else assert.match(res.body, name === 'MCP section' || name.startsWith('REST') ? /live_edits_not_saved/ : /could not be saved yet/, name);
    assert.ok(tries > triesBefore, `${name} tried to save first`);
  }
  await assert.rejects(flushRoomState(p.id), CollabFlushError, 'one single save, as before a first guest share');
  assert.equal(JSON.stringify([await docBlock(p.id), await history(p.id)]), before);
  assert.equal(await hasStoredState(p.id), true);
  assert.equal(l.b.ws.readyState, WebSocket.OPEN, 'nobody was thrown out');

  // Reading does not depend on it: the page as it is stored.
  const read = await call('GET', `/pages/${p.id}/blocks`, owner.token);
  assert.equal(read.status, 200);
  assert.doesNotMatch(read.body, /live\d/);

  setCollabWriterForTest(null);
  const res = await save({ force: true });
  assert.equal(res.status, 200, res.body);
  await l.b.closed;
  await assertNothingLost(p.id, l);
});

test('a 503 says when to try again, in the shape of each API', async () => {
  const p = await page('503 shape');
  await live(p.id);
  setCollabWriterForTest({ materializeDoc: async () => Promise.reject(new Error('projector down')) });
  const web = await app.inject({ method: 'DELETE', url: `/blocks/${p.block}`, headers: auth(owner.token) });
  const v1 = await app.inject({ method: 'PUT', url: `/v1/pages/${p.id}/content`, headers: auth(rest), payload: { document: outside } });
  assert.deepEqual([web.statusCode, web.headers['retry-after'], v1.statusCode, v1.headers['retry-after']], [503, '2', 503, '2']);
  assert.deepEqual(Object.keys(JSON.parse(web.body) as object), ['error']);
  const link = `/share/${await sharePage(p.id, 'edit')}/blocks`;
  const post = await app.inject({ method: 'POST', url: link, payload: { blockId: p.block, position: 'V', type: 'doc', content: JSON.stringify(outside) } });
  const del = await app.inject({ method: 'DELETE', url: `${link}/${p.block}` });
  assert.deepEqual([post.statusCode, post.headers['retry-after'], del.statusCode, del.headers['retry-after']], [503, '2', 503, '2']);
  assert.equal((JSON.parse(v1.body) as { error: { code: string } }).error.code, 'live_edits_not_saved');
});

// ---------------------------------------------------------------------------------------------------------------------
// Who may not write the page saves nothing and learns nothing.
// ---------------------------------------------------------------------------------------------------------------------

test('a viewer, a stranger, a wrong token and a view-only link save nothing and get the answers of a page nobody has open', async () => {
  const busy = await page('Someone is writing');
  const quiet = await page('Nobody is here');
  const viewLinks = { [busy.id]: await sharePage(busy.id, 'view'), [quiet.id]: await sharePage(quiet.id, 'view') };
  const l = await live(busy.id);
  const doc = JSON.stringify(outside);
  const attempts = async (p: Page): Promise<Array<[number, string]>> => {
    const versionId = (JSON.parse((await call('GET', `/pages/${p.id}/versions`, owner.token)).body) as { items: Array<{ id: string }> }).items[0].id;
    const out: Array<[number, string]> = [];
    for (const who of [viewer, stranger]) {
      for (const a of [
        await call('PATCH', `/blocks/${p.block}`, who.token, { content: doc, baseVersion: p.version }),
        await call('PATCH', `/blocks/${p.block}`, who.token, { content: doc, force: true }),
        await call('DELETE', `/blocks/${p.block}`, who.token),
        await call('POST', '/blocks', who.token, { pageId: p.id, type: 'doc', content: doc }),
        await call('POST', `/pages/${p.id}/versions/${versionId}/restore`, who.token),
        await call('GET', `/pages/${p.id}/blocks`, who.token),
      ]) out.push([a.status, a.body.replaceAll(p.id, 'PAGE').replaceAll(p.block, 'BLOCK').replace(/"(created|updated)At":"[^"]*"/g, '')]);
    }
    for (const token of [viewLinks[p.id], 'not-a-real-token']) {
      for (const a of [
        await call('POST', `/share/${token}/blocks`, null, { blockId: p.block, position: 'V', type: 'doc', content: doc }),
        await call('DELETE', `/share/${token}/blocks/${p.block}`, null),
      ]) out.push([a.status, a.body]);
    }
    return out;
  };
  const [atBusy, atQuiet] = [await attempts(busy), await attempts(quiet)];
  assert.deepEqual(atBusy, atQuiet);
  assert.deepEqual(atBusy.map(([status]) => status), [403, 403, 403, 403, 403, 200, 404, 404, 404, 404, 404, 404, 403, 403, 404, 404]);
  assert.equal((await docBlock(busy.id))!.version, busy.version, 'nothing was saved');
  assert.equal((await history(busy.id)).length, 1);
  assert.equal(l.b.ws.readyState, WebSocket.OPEN);
});

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------

test('whoever may write the page reads it with the live words; with nothing unsaved a read saves nothing', async () => {
  const p = await page('Read while writing');
  const l = await live(p.id);
  const seen = l.seen();
  const read = await call('GET', `/pages/${p.id}/blocks`, mate.token);
  assert.equal(read.status, 200);
  for (const w of seen) assert.ok(read.body.includes(w), w);
  l.stop();
  await settled(p.id, l.a);
  assert.equal((await call('GET', `/pages/${p.id}/blocks`, mate.token)).status, 200);
  const { version } = (await docBlock(p.id))!;
  assert.equal(liveState(p.id), 'saved');
  assert.equal((await call('GET', `/pages/${p.id}/blocks`, mate.token)).status, 200);
  assert.equal((await docBlock(p.id))!.version, version);
  assert.equal(l.b.ws.readyState, WebSocket.OPEN);
});

// ---------------------------------------------------------------------------------------------------------------------
// Guests
// ---------------------------------------------------------------------------------------------------------------------

test('a guest editor reads and saves the page with the live words; a guest viewer saves nothing', async () => {
  const p = await page('Guests');
  const editor = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'live-editor');
  const reader = await inviteNewGuest(app, superC, owner, p.id, 'viewer', 'live-reader');
  const { version } = (await docBlock(p.id))!;
  const l = await live(p.id);
  assert.equal((await call('GET', `/pages/${p.id}/blocks`, reader.token)).status, 200);
  assert.equal((await call('PATCH', `/blocks/${p.block}`, reader.token, { content: JSON.stringify(outside), force: true })).status, 403);
  assert.equal((await docBlock(p.id))!.version, version, 'the guest viewer saved nothing');

  const seen = l.seen();
  const read = await call('GET', `/pages/${p.id}/blocks`, editor.token);
  for (const w of seen) assert.ok(read.body.includes(w), w);

  const old = await call('PATCH', `/blocks/${p.block}`, editor.token, { content: JSON.stringify(outside), baseVersion: version });
  assert.equal(old.status, 409, old.body);
  assert.equal(l.b.ws.readyState, WebSocket.OPEN);

  while (liveState(p.id) !== 'unsaved') await sleep(1);
  setCollabWriterForTest({ materializeDoc: async () => Promise.reject(new Error('projector down')) });
  const refused = await call('PATCH', `/blocks/${p.block}`, editor.token, { content: JSON.stringify(outside), force: true });
  assert.equal(refused.status, 503, refused.body);
  setCollabWriterForTest(null);

  const res = await call('PATCH', `/blocks/${p.block}`, editor.token, { content: JSON.stringify(outside), force: true });
  assert.equal(res.status, 200, res.body);
  await l.b.closed;
  assert.match((await docBlock(p.id))!.content, /from outside/);
  await assertNothingLost(p.id, l);
});

test('a guest whose live session has just ended reads the page with their own last words, and saves it without a conflict', async () => {
  const p = await page('Guest types');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'live-typist');
  const l = await live(p.id, guest);
  l.stop();
  l.a.ws.close();
  await l.a.closed;
  while (liveState(p.id) === 'arriving') await sleep(1);
  const read = JSON.parse((await call('GET', `/pages/${p.id}/blocks`, guest.token)).body) as Array<{ type: string; version: number; content: string }>;
  const doc = read.find((b) => b.type === 'doc')!;
  for (const w of l.seen()) assert.ok(doc.content.includes(w), w);
  const res = await call('PATCH', `/blocks/${p.block}`, guest.token, { content: doc.content, baseVersion: doc.version });
  assert.equal(res.status, 200, res.body);
});

// ---------------------------------------------------------------------------------------------------------------------
// Somebody's edit is refused, and everybody on the page has to load it again
// ---------------------------------------------------------------------------------------------------------------------

/** How a session ends over an edit that cannot be accepted; each sends something with the word `refused` in it. */
const refusals: Record<string, { hooks: Parameters<typeof setCollabWriterForTest>[0]; send: (c: Client, pageId: string) => void | Promise<void> }> = {
  'an edit with forbidden content': { hooks: null, send: (c) => insertNode(c, 'script') },
  'forbidden content nobody can be blamed for': { hooks: { attributionBudget: { maxBytes: 1 } }, send: (c) => insertNode(c, 'script') },
  "the session's own document has gone bad": {
    hooks: null,
    send: (_c, pageId) => {
      insertNode({ doc: getRoomForTest(pageId)!.doc }, 'script');
      return flushRoomState(pageId);
    },
  },
};

function insertNode(c: Pick<Client, 'doc'>, name: string): void {
  c.doc.transact(() => {
    const node = new Y.XmlElement(name);
    const text = new Y.XmlText();
    text.insert(0, 'refused');
    node.insert(0, [text]);
    c.doc.getXmlFragment('default').insert(0, [node]);
  });
}

test('an edit is refused: what others had typed before it is there for whoever reads or saves the page next', async () => {
  for (const [what, { hooks, send }] of Object.entries(refusals)) {
    for (const next of ['a read', 'a save'] as const) {
      const name = `${what}, then ${next}`;
      const p = await page(name);
      const typist = await connect(p.id, mate);
      const reader = await connect(p.id, viewer);
      const third = await connect(p.id, owner);
      const word = type(typist);
      while (!reader.doc.getXmlFragment('default').toString().includes(word)) await sleep(2);
      assert.equal((await docBlock(p.id))!.version, p.version, 'the word is not in the document yet');

      setCollabWriterForTest(hooks);
      await send(third, p.id);
      await Promise.all([typist.closed, reader.closed, third.closed]);
      clearCollabTicketState(); // whoever was suspended may come back
      if (next === 'a read') {
        const read = JSON.parse((await call('GET', `/pages/${p.id}/blocks`, owner.token)).body) as Array<{ type: string; version: number; content: string }>;
        const doc = read.find((b) => b.type === 'doc')!;
        assert.ok(doc.content.includes(word), name);
        const again = await connect(p.id, mate);
        const res = await call('PATCH', `/blocks/${p.block}`, owner.token, { content: doc.content, baseVersion: doc.version });
        assert.equal(res.status, 200, `${name}: ${res.body}`);
        await again.closed;
      } else {
        const old = await call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), baseVersion: p.version });
        assert.equal(old.status, 409, `${name}: ${old.body}`);
      }
      const kept = `${(await docBlock(p.id))!.content} ${(await history(p.id)).join(' ')}`;
      assert.ok(kept.includes(word), name);
      assert.doesNotMatch(kept + [typist, reader].map((c) => c.doc.getXmlFragment('default').toString()).join(' '), /refused|script/, name);
      setCollabWriterForTest(null);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Opening a page is no edit; what a stopped server had not written yet is
// ---------------------------------------------------------------------------------------------------------------------

/** Documents whose stored text is not what a live session would write: other key order, attributes left out, split text. */
const shapes = [
  { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Title' }] },
  { type: 'paragraph', content: [{ type: 'text', text: 'one ' }, { type: 'text', text: 'piece', marks: [{ type: 'italic' }, { type: 'bold' }] }] },
  { type: 'paragraph', content: [{ type: 'text', text: 'split ' }, { type: 'text', text: 'text' }] },
  { type: 'paragraph' },
  { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'done' }] }] }] },
  { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'first' }] }] }] },
  { type: 'codeBlock', content: [{ type: 'text', text: 'let a = 1' }] },
  {
    type: 'table',
    content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'cell' }] }] }] }],
  },
];

test('a page that is open but not typed on: a write with the version it has read goes through, and nothing is saved for nobody', async () => {
  for (const doc of [paragraph('before'), { type: 'doc', content: shapes }]) {
    const p = await page('Only looked at', doc);
    const a = await connect(p.id, mate);
    const b = await connect(p.id, viewer);
    assert.equal(await settled(p.id, a, b), 'saved');
    const before = await history(p.id);
    const res = await call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), baseVersion: p.version });
    assert.equal(res.status, 200, res.body);
    assert.equal((await docBlock(p.id))!.version, p.version + 1);
    const added = (await history(p.id)).filter((h) => !before.includes(h));
    assert.equal(added.length, 1);
    assert.match(added[0], /from outside/);
    await Promise.all([a.closed, b.closed]);
  }
});

test('opening a page changes nothing about it, whatever is on it and however it was written', async () => {
  const { schema, toUpdate } = await loadEditorSchema();
  const blocks: unknown[] = [...shapes];
  for (const type of Object.values(schema.nodes)) {
    if (['doc', 'text', 'toggleSummary', 'toggleContent'].includes(type.name)) continue; // the last two come with a toggle
    let node = type.createAndFill(REQUIRED_ATTRS[type.name])!;
    if (type.isInline) node = schema.nodes.paragraph.createChecked(null, node);
    for (const wrapper of [...schema.nodes.doc.contentMatch.findWrapping(node.type)!].reverse()) node = wrapper.createAndFill(null, node)!;
    blocks.push(node.toJSON());
  }
  const everything = { type: 'doc', content: blocks };
  const p = await page('Everything', everything);
  const [first] = (await superC.query(`SELECT id FROM page_versions WHERE page_id = $1 AND content IS NOT NULL ORDER BY created_at DESC`, [p.id])).rows as Array<{ id: string }>;
  const ways: Record<string, () => Promise<unknown>> = {
    'saved by the web app': async () => undefined,
    'typed live': async () => {
      const c = await connect(p.id, mate);
      c.doc.transact(() => {
        const page = c.doc.getXmlFragment('default');
        page.delete(0, page.length);
      });
      Y.applyUpdate(c.doc, toUpdate(schema.nodeFromJSON(everything)));
      await settled(p.id, c);
      c.ws.close();
      await c.closed;
      await flushRoomState(p.id);
    },
    'REST v1': async () => assert.equal((await call('PUT', `/v1/pages/${p.id}/content`, rest, { document: everything })).status, 200),
    'text from an assistant': async () => assert.equal((await mcpCall('append_to_page', { pageId: p.id, text: '# Title\n\n- one **bold**\n- two\n\n1. first' })).status, 200),
    restored: async () => assert.equal((await call('POST', `/pages/${p.id}/versions/${first.id}/restore`, owner.token)).status, 200),
  };
  const state = async () => ({
    block: await docBlock(p.id),
    page: (await superC.query(`SELECT updated_at, updated_by, row_version FROM pages WHERE id = $1`, [p.id])).rows[0],
    history: await history(p.id),
  });
  let last = 0;
  for (const [way, write] of Object.entries(ways)) {
    await write();
    await closeAllCollabRooms();
    const written = await state();
    assert.ok(written.block!.version > last, way);
    last = written.block!.version;
    // First from the document, then from what the live session has stored beside it.
    for (const time of ['first', 'second', 'third']) {
      const c = await connect(p.id, mate);
      assert.equal(await settled(p.id, c), 'saved', `${way}, opened for the ${time} time`);
      c.ws.close();
      await c.closed;
      await closeAllCollabRooms();
      assert.deepEqual(await state(), written, `${way}, opened for the ${time} time`);
    }
  }
});

/** A page whose server was killed while two people typed: the stored Y state has words that the document block lacks. */
async function killedWhileTyping(title: string): Promise<{ p: Page; words: string[] }> {
  const p = await page(title);
  const l = await live(p.id);
  l.stop();
  await settled(p.id, l.a); // or a last word that is still on its way is counted, but not in the state read next
  const stored = (await superC.query(`SELECT to_jsonb(y) AS row FROM page_ydocs y WHERE page_id = $1`, [p.id])).rows[0] as { row: object };
  const versions = (await superC.query(`SELECT id FROM page_versions WHERE page_id = $1`, [p.id])).rows.map((r: { id: string }) => r.id);
  const { content, version } = (await docBlock(p.id))!;
  const words = [...l.seen()];
  await closeAllCollabRooms();
  await Promise.all([l.a.closed, l.b.closed]);
  // The database as it was at that moment.
  await superC.query(`UPDATE blocks SET content = $2, version = $3 WHERE id = $1`, [p.block, content, version]);
  await superC.query(`DELETE FROM page_versions WHERE page_id = $1 AND NOT (id = ANY($2))`, [p.id, versions]);
  await superC.query(`DELETE FROM page_ydocs WHERE page_id = $1`, [p.id]);
  await superC.query(`INSERT INTO page_ydocs SELECT * FROM jsonb_populate_record(null::page_ydocs, $1)`, [JSON.stringify(stored.row)]);
  assert.equal(content.includes(words[0]), false);
  return { p, words };
}

const missing = (text: string, words: string[]) => words.filter((w) => !text.includes(w));

test('the server was killed before the last words were written: the next person who opens the page gets them into the document', async () => {
  for (const waiting of [false, true]) {
    setCollabWriterForTest(null);
    const { p, words } = await killedWhileTyping('Killed');
    setCollabWriterForTest({ materializeDebounceMs: 100 });
    if (waiting) {
      // Stored by an old version of the server together with an edit whose predecessor never arrived: written anew on opening.
      const typist = new Y.Doc();
      const updates: Uint8Array[] = [];
      typist.on('update', (u: Uint8Array) => updates.push(u));
      typist.getText('gap').insert(0, 'a');
      typist.getText('gap').insert(1, 'b');
      const { state } = (await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [p.id])).rows[0] as { state: Buffer };
      await superC.query(`UPDATE page_ydocs SET state = $2 WHERE page_id = $1`, [p.id, Buffer.from(Y.mergeUpdates([new Uint8Array(state), updates[1]]))]);
    }
    const c = await connect(p.id, viewer);
    assert.deepEqual(missing(c.doc.getXmlFragment('default').toString(), words), []);
    const until = Date.now() + 10_000;
    while ((await docBlock(p.id))!.version === p.version && Date.now() < until) await sleep(50);
    const block = (await docBlock(p.id))!;
    assert.deepEqual(missing(block.content, words), []);
    assert.equal(block.version, p.version + 1);
    assert.equal(c.ws.readyState, WebSocket.OPEN);
  }
});

test('the server was killed before the last words were written, and a write comes right after the page is opened: nothing is lost', async () => {
  for (const force of [true, false]) {
    const { p, words } = await killedWhileTyping('Killed, then written');
    await connect(p.id, viewer);
    const res = await call('PATCH', `/blocks/${p.block}`, owner.token, {
      content: JSON.stringify(outside),
      ...(force ? { force } : { baseVersion: p.version }),
    });
    assert.equal(res.status, force ? 200 : 409, res.body);
    assert.deepEqual(missing(`${(await docBlock(p.id))!.content} ${(await history(p.id)).join(' ')}`, words), []);
  }
});

test('a page whose stored state says the same as its document is not written again when it is opened', async () => {
  const p = await page('Same', { type: 'doc', content: shapes });
  const reopen = async (): Promise<LiveState> => {
    const c = await connect(p.id, mate);
    const state = await settled(p.id, c);
    c.ws.close();
    await c.closed;
    await closeAllCollabRooms();
    return state;
  };
  assert.equal(await reopen(), 'saved');
  assert.equal(await hasStoredState(p.id), true);
  assert.equal(await reopen(), 'saved');
  // The same document as another version of the server may have stored it: other key order, an attribute that says nothing.
  const { content } = (await docBlock(p.id))!;
  const other = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(other);
    if (n === null || typeof n !== 'object') return n;
    const node = Object.fromEntries(Object.entries(n).reverse().map(([k, v]) => [k, other(v)]));
    return node.type === 'paragraph' ? { ...node, attrs: { blockColor: null } } : node;
  };
  const rewritten = JSON.stringify(other(JSON.parse(content)));
  assert.notEqual(rewritten, content);
  await superC.query(`UPDATE blocks SET content = $2 WHERE id = $1`, [p.block, rewritten]);
  assert.equal(await reopen(), 'saved');
  assert.deepEqual(await docBlock(p.id), { id: p.block, version: p.version, content: rewritten });

  // A document that cannot be read is replaced by the stored state, which is what everybody on the page sees.
  await superC.query(`UPDATE blocks SET content = '{' WHERE id = $1`, [p.block]);
  assert.equal(await reopen(), 'unsaved');
  assert.match((await docBlock(p.id))!.content, /Title/);
});

/** A page whose live session has just ended over a refused edit; `word` was typed before that and waits to be saved. */
async function refusedJustNow(title: string): Promise<{ p: Page; typist: Client; word: string }> {
  const p = await page(title);
  const [typist, other, third] = [await connect(p.id, mate), await connect(p.id, viewer), await connect(p.id, owner)];
  const word = type(typist);
  while (!other.doc.getXmlFragment('default').toString().includes(word)) await sleep(2);
  insertNode(third, 'script');
  await Promise.all([typist.closed, other.closed, third.closed]);
  // Until the refusal is on record nobody gets in: who comes in that moment is told to come again (1013), as browsers do.
  while (getRoomForTest(p.id)) await sleep(1);
  clearCollabTicketState();
  assert.equal(liveState(p.id), 'unsaved');
  return { p, typist, word };
}

test('words that wait to be saved, and somebody opens the page while they are: the new session goes on with them, nobody reloads', async () => {
  const read = async (id: string) => assert.equal((await call('GET', `/pages/${id}/blocks`, owner.token)).status, 200);
  const orders: Record<string, (p: Page) => Promise<Client>> = {
    'read while the page is opening': async (p) => {
      let reading: Promise<void> | undefined;
      setCollabWriterForTest({
        afterRoomStateLoad: async (id) => {
          if (id !== p.id || reading) return;
          reading = read(p.id);
          await sleep(150);
        },
      });
      const c = await connect(p.id, mate);
      await reading;
      return c;
    },
    'the timer comes while the page is opening': async (p) => {
      setCollabWriterForTest({ afterRoomStateLoad: async (id) => void (id === p.id && (await sleep(300))) });
      return connect(p.id, mate);
    },
    'opened while the read saves them': async (p) => {
      // Saving waits for this lock, opening does not.
      await superC.query('BEGIN');
      await superC.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [p.id]);
      const reading = read(p.id);
      await sleep(100);
      const opening = connect(p.id, mate);
      await sleep(150);
      await superC.query('COMMIT');
      await reading;
      return opening;
    },
  };
  for (const [name, open] of Object.entries(orders)) {
    await closeAllCollabRooms(); // the next save that waits starts the timer anew
    setCollabWriterForTest({ pendingProjectionRetryMs: name.startsWith('the timer') ? 150 : 60_000 });
    const { p, typist, word } = await refusedJustNow(name);
    const c = await open(p);
    setCollabWriterForTest(null);
    const later = type(c);
    while (!wordsIn((await docBlock(p.id))!.content).has(later)) {
      assert.equal(c.ws.readyState, WebSocket.OPEN, `${name}: nobody has to reload`);
      await flushRoomState(p.id);
    }
    assert.ok(wordsIn((await docBlock(p.id))!.content).has(word), name);
    // It is still the document the typist's browser has: that one only needs to send and get what is missing.
    Y.applyUpdate(typist.doc, Y.encodeStateAsUpdate(c.doc));
    assert.equal(typist.doc.getXmlFragment('default').toString(), c.doc.getXmlFragment('default').toString(), name);
    c.ws.close();
    await c.closed;
  }
});

test('words that wait to be saved are saved although the live state cannot be stored with them, and the next session has them', async () => {
  const { p, word } = await refusedJustNow('Only the document');
  setCollabWriterForTest({ persistYdoc: down });
  assert.equal((await call('GET', `/pages/${p.id}/blocks`, owner.token)).status, 200);
  assert.ok((await docBlock(p.id))!.content.includes(word));
  assert.equal(liveState(p.id), 'none');
  setCollabWriterForTest(null);
  const c = await connect(p.id, mate);
  const later = type(c);
  while (!(await docBlock(p.id))!.content.includes(later)) await flushRoomState(p.id);
  const now = (await docBlock(p.id))!.content;
  for (const w of [word, later]) assert.equal(now.split(w).length, 2, `${w} is there once`);
});

test('somebody writes from outside between the save of waiting words and that of their live state: it comes after both', async () => {
  const { p, word } = await refusedJustNow('In between');
  let writing: ReturnType<typeof call> | undefined;
  let answered = false;
  setCollabWriterForTest({
    persistYdoc: async () => {
      writing = call('PATCH', `/blocks/${p.block}`, mate.token, { content: JSON.stringify(outside), force: true });
      void writing.then(() => (answered = true));
      await sleep(100);
      assert.equal(answered, false);
      setCollabWriterForTest(null);
    },
  });
  assert.equal((await call('GET', `/pages/${p.id}/blocks`, owner.token)).status, 200);
  assert.equal((await writing!).status, 200);
  assert.match((await docBlock(p.id))!.content, /from outside/);
  assert.ok((await history(p.id)).some((h) => h.includes(word)));
  const c = await connect(p.id, mate);
  assert.match(c.doc.getXmlFragment('default').toString(), /from outside/);
});

test('words that wait to be saved, but the document has been replaced meanwhile: they are kept in the history', async () => {
  const { p, word } = await refusedJustNow('Replaced meanwhile');
  await superC.query(`UPDATE blocks SET version = version + 1 WHERE id = $1`, [p.block]); // a write whose commit was not confirmed
  const write = () => call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), force: true });
  assert.equal((await withoutFunction('collab_keep_in_history', 'refused', write)).status, 503);
  assert.equal((await write()).status, 200);
  assert.ok((await history(p.id)).some((h) => h.includes(word)));
});

test('the same, and the next thing that happens is that somebody opens the page: the words are kept all the same', async () => {
  const { p, word } = await refusedJustNow('Replaced, then opened');
  await superC.query(`UPDATE blocks SET content = $2, version = version + 1 WHERE id = $1`, [p.block, JSON.stringify(outside)]);
  const c = await connect(p.id, viewer);
  assert.match(c.doc.getXmlFragment('default').toString(), /from outside/);
  const kept = (await superC.query(`SELECT author_user_id FROM page_versions WHERE page_id = $1 AND content::text LIKE $2`, [p.id, `%${word}%`])).rows;
  assert.deepEqual(kept, [{ author_user_id: mate.userId }]);
  assert.equal(liveState(p.id), 'saved');
});

test('the same, and the history cannot be written: the page opens and takes edits, and the words go on waiting', async () => {
  await closeAllCollabRooms(); // the next save that waits starts the timer anew
  setCollabWriterForTest({ pendingProjectionRetryMs: 50 });
  const { p, word, c, later } = await withoutFunction('collab_keep_in_history', 'refused', async () => {
    const { p, word } = await refusedJustNow('Replaced, then opened, not kept');
    await superC.query(`UPDATE blocks SET content = $2, version = version + 1 WHERE id = $1`, [p.block, JSON.stringify(outside)]);
    const c = await connect(p.id, mate);
    const later = type(c);
    while (!(await docBlock(p.id))!.content.includes(later)) await flushRoomState(p.id).catch(() => undefined);
    assert.equal((await history(p.id)).some((h) => h.includes(word)), false);
    assert.equal(liveState(p.id), 'unsaved');
    return { p, word, c, later };
  });
  const end = Date.now() + 5_000;
  while (!(await history(p.id)).some((h) => h.includes(word)) && Date.now() < end) await sleep(20);
  assert.ok((await history(p.id)).some((h) => h.includes(word)));
  assert.match((await docBlock(p.id))!.content, new RegExp(`from outside.*${later}`));
  assert.equal(c.ws.readyState, WebSocket.OPEN);
});

// ---------------------------------------------------------------------------------------------------------------------
// A live session that is out of date: its document was replaced and it did not notice
// ---------------------------------------------------------------------------------------------------------------------

test('a session that opened with an old document is replaced as soon as an editor is on it, and the page takes edits and writes again', async () => {
  for (const guests of ['1', '0']) {
    process.env.JOTBURY_GUESTS = guests;
    try {
      const p = await page(`Overtaken, guests ${guests}`);
      // Writes from outside overtake each load of the page; with guests off, that is not even noticed.
      const overtaken = guests === '1' ? 3 : 1;
      let n = 0;
      setCollabWriterForTest({
        afterRoomStateLoad: async (id) => {
          if (id !== p.id || n === overtaken) return;
          n += 1;
          const res = await call('PUT', `/v1/pages/${p.id}/content`, rest, { document: paragraph(`overtaking ${n}`) });
          assert.equal(res.status, 200, res.body);
        },
      });
      const looking = await connect(p.id, viewer);
      assert.equal(n, overtaken);
      const last = `overtaking ${n}`;
      const shows = (c: Client) => c.doc.getXmlFragment('default').toString();
      assert.equal(shows(looking).includes(last), false, 'the session has an old document');

      // The answer of an editor's browser to the first sync is enough.
      const a = await connect(p.id, owner);
      const word = type(a);
      await Promise.all([a.closed, looking.closed]);
      assert.ok(a.control.includes('reload') && looking.control.includes('reload'), 'both are told to load the page again');
      assert.ok(shows(a).includes(word), 'its writer still has the word');

      const again = await connect(p.id, owner);
      assert.ok(shows(again).includes(last));
      const later = type(again);
      while (!wordsIn((await docBlock(p.id))!.content).has(later)) await flushRoomState(p.id);
      const res = await call('PUT', `/v1/pages/${p.id}/content`, rest, { document: outside });
      assert.equal(res.status, 200, res.body);
      await again.closed;
      assert.ok((await history(p.id)).some((h) => h.includes(later)));
    } finally {
      process.env.JOTBURY_GUESTS = '1';
    }
  }
});

/** The database has committed a write from outside, but the answer never arrives, so the session is not told. */
async function commitNotConfirmed(title: string): Promise<{ p: Page; l: Live; word: string }> {
  const p = await page(title);
  const l = await live(p.id);
  l.stop();
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id);
  const word = type(l.a);
  while (!l.seen().has(word)) await sleep(1);
  await superC.query(`UPDATE blocks SET content = $2, version = version + 1 WHERE id = $1`, [p.block, JSON.stringify(outside)]);
  assert.equal(wordsIn((await docBlock(p.id))!.content).has(word), false);
  return { p, l, word };
}

test('words shown to others by a session that missed a write are kept in the page history when it is replaced', async () => {
  for (const next of ['a write', 'the next save'] as const) {
    const { p, l, word } = await commitNotConfirmed(`Not confirmed, then ${next}`);
    if (next === 'a write') {
      const res = await call('PATCH', `/blocks/${p.block}`, mate.token, { content: JSON.stringify(paragraph('afterwards')), force: true });
      assert.equal(res.status, 200, res.body);
    } else {
      await flushRoomState(p.id);
      assert.match((await docBlock(p.id))!.content, /from outside/, 'the write that was committed stays');
    }
    await Promise.all([l.a.closed, l.b.closed]);
    await assertNothingLost(p.id, l);
    const kept = (await superC.query(`SELECT author_user_id, author_kind FROM page_versions WHERE page_id = $1 AND content::text LIKE $2`, [p.id, `%${word}%`])).rows;
    assert.deepEqual(kept, [{ author_user_id: owner.userId, author_kind: 'user' }]);
    assert.deepEqual([l.a.reloads, l.b.reloads], [[undefined], [undefined]], 'the word was never on the page, so its writer is asked');
  }
});

test('the last words of somebody who has left are kept in the history when the document is replaced under them', async () => {
  // Either their store comes after the write from outside, or it was just in time and the write then takes it away.
  // Whoever is still connected has them on the screen and is told to reload, so then there is no entry.
  for (const [stored, leaves] of [['too late', true], ['just in time', true], ['too late', false]] as const) {
    const p = await page(`Stored ${stored}, ${leaves ? 'left' : 'still there'}`);
    const [stays, goes] = [await connect(p.id, owner), await connect(p.id, mate)];
    let word = '';
    let store!: () => void;
    const mayStore = new Promise<void>((resolve) => (store = resolve));
    await withIdentity(owner.userId, async (tx) => {
      await replaceLiveDoc(p.id, tx);
      setCollabWriterForTest({ beforeBatchPersist: () => mayStore, ...(stored === 'just in time' ? { persistYdoc: async () => {} } : {}) });
      word = type(goes);
      while (liveState(p.id) !== 'arriving') await sleep(1);
      if (leaves) goes.ws.close();
      while (leaves && (getRoomForTest(p.id) as never as { leavers: Set<unknown> }).leavers.size === 0) await sleep(1);
      if (stored === 'just in time') store();
      await sleep(30);
      await tx.$executeRawUnsafe(`UPDATE blocks SET content = $2, version = version + 1 WHERE id = $1`, p.block, JSON.stringify(outside));
    });
    store();
    await Promise.all([stays.closed, goes.closed]);
    const kept = async () => (await superC.query(`SELECT author_user_id FROM page_versions WHERE page_id = $1 AND content::text LIKE $2`, [p.id, `%${word}%`])).rows;
    const end = Date.now() + (leaves ? 15_000 : 200);
    while ((await kept()).length === 0 && Date.now() < end) await sleep(10);
    assert.deepEqual(await kept(), leaves ? [{ author_user_id: mate.userId }] : [], `${stored}, ${leaves}`);
    assert.match((await docBlock(p.id))!.content, /from outside/);
    setCollabWriterForTest(null);
  }
});

test('while the words of an outdated session cannot be kept, it is not replaced and no write gets past it', async () => {
  const { p, l } = await commitNotConfirmed('Not kept yet');
  const write = () => call('PATCH', `/blocks/${p.block}`, mate.token, { content: JSON.stringify(outside), force: true });
  const refused = await withoutFunction('collab_keep_in_history', 'refused', write);
  assert.equal(refused.status, 503, refused.body);
  assert.equal(l.b.ws.readyState, WebSocket.OPEN);
  const res = await write();
  assert.equal(res.status, 200, res.body);
  await assertNothingLost(p.id, l);
});

test('only a document goes into the history, and only of a page that is there', async () => {
  const p = await page('Kept');
  const before = (await history(p.id)).length;
  const keep = (id: string | null, doc: string | null, author: string | null = null) =>
    superC.query(`SELECT collab_keep_in_history($1, $2, $3)`, [id, doc, author]);
  await assert.rejects(keep(null, '{"type":"doc"}'), /null argument/);
  await assert.rejects(keep(p.id, null), /null argument/);
  await assert.rejects(keep(p.id, '{"type":"paragraph"}'), /type=doc/);
  await assert.rejects(keep(p.id, `{"type":"doc","x":"${'x'.repeat(8 * 1024 * 1024)}"}`), /8 MB/);
  await keep(crypto.randomUUID(), '{"type":"doc"}');
  assert.equal((await history(p.id)).length, before);
  for (const again of [1, 2]) {
    await keep(p.id, '{"type":"doc","content":[]}', crypto.randomUUID());
    assert.equal((await history(p.id)).length, before + 1, `asked ${again} times`);
  }
  const { rows } = await superC.query(`SELECT author_user_id, author_kind, reason FROM page_versions WHERE page_id = $1 ORDER BY created_at DESC LIMIT 1`, [p.id]);
  assert.deepEqual(rows, [{ author_user_id: null, author_kind: 'system', reason: 'edit' }]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The time between saving the live edits and the commit of the write
// ---------------------------------------------------------------------------------------------------------------------

/** A page that comes back to live editing: it has its connection, and has not answered on it. */
async function comesBack(pageId: string, actor: Actor): Promise<WebSocket> {
  const res = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(actor.token), payload: { pageId } });
  const { ticket } = JSON.parse(res.body) as { ticket: string };
  const ws = new WebSocket(`${baseWsUrl}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
    headers: { origin: baseWsUrl.replace(/^ws:/, 'http:') },
  });
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (!isBinary && (JSON.parse(raw.toString()) as { type: string }).type === 'ready') resolve();
    });
  });
  return ws;
}

/** A save that is wanted only if nobody else is live on the page. */
async function saveIfAlone(method: 'POST' | 'PATCH', url: string, actor: Actor, payload: object): Promise<Answer> {
  const res = await app.inject({ method, url, headers: { ...auth(actor.token), 'x-only-if-alone': '1' }, payload });
  return { status: res.statusCode, body: res.body };
}

test('a save that is wanted only if nobody else is live: made when only the page that comes back is there', async () => {
  const p = await page('Alone');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'live-alone-guest');
  let version = p.version;
  for (const who of [owner, guest]) {
    for (const there of [false, true]) {
      const ws = there ? await comesBack(p.id, who) : null;
      const url = `/blocks/${p.block}`;
      assert.equal((await saveIfAlone('PATCH', url, who, { content: JSON.stringify(outside), baseVersion: version + 1 })).status, 409);
      const text = JSON.stringify(paragraph(`alone ${version}`));
      const saved = await saveIfAlone('PATCH', url, who, { content: text, baseVersion: version });
      assert.equal(saved.status, 200, saved.body);
      version += 1;
      assert.match((await docBlock(p.id))!.content, new RegExp(`alone ${version - 1}`));
      ws?.close();
    }
  }
  const empty = await createPage(app, owner, 'Alone and empty', { visibility: 'workspace' });
  assert.equal((await saveIfAlone('POST', '/blocks', owner, { pageId: empty, type: 'doc', content: JSON.stringify(outside) })).status, 200);
});

test('a save that is wanted only if nobody else is live: refused when somebody is, also in a second tab, and nobody is interrupted', async () => {
  const p = await page('Not alone');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'live-not-alone-guest');
  const url = `/blocks/${p.block}`;
  for (const [who, other] of [[owner, mate], [owner, owner], [guest, mate], [guest, guest], [owner, viewer]] as const) {
    const back = await comesBack(p.id, who);
    const there = await connect(p.id, other);
    const { version } = (await docBlock(p.id))!;
    const entries = (await history(p.id)).length;
    // Another version, too: what the other one types changes it all the time.
    for (const baseVersion of [version, version + 1, undefined]) {
      const answer = await saveIfAlone('PATCH', url, who, { content: JSON.stringify(outside), baseVersion });
      assert.equal(answer.status, 412, answer.body);
    }
    const word = other === viewer ? null : type(there);
    await settled(p.id, there);
    assert.deepEqual(there.control, ['ready'], 'not told to start over');
    assert.equal((await history(p.id)).length, entries);
    await flushRoomState(p.id);
    const now = (await docBlock(p.id))!;
    assert.equal(now.version, version + (word ? 1 : 0));
    assert.ok(!now.content.includes('from outside'));
    if (word) assert.ok(now.content.includes(word));
    back.close();
    there.ws.close();
    while (getRoomClientCount(p.id) > 0) await sleep(5);
  }
});

test('a save that is wanted only if nobody else is live: made by a page without a connection, anybody who has one is somebody else', async () => {
  const p = await page('No connection');
  const body = { content: JSON.stringify(outside), baseVersion: p.version };
  const refused = async (leave: () => void) => {
    const answer = await saveIfAlone('PATCH', `/blocks/${p.block}`, owner, body);
    assert.equal(answer.status, 412, answer.body);
    leave();
    while (getRoomClientCount(p.id) > 0) await sleep(5);
  };
  const tab = await connect(p.id, owner);
  await settled(p.id, tab);
  await refused(() => tab.ws.close());
  const back = await comesBack(p.id, mate);
  await refused(() => back.close());
  registerOthersLiveReader(undefined as never);
  assert.doesNotThrow(() => refuseIfOthersLive(p.id, owner.userId), 'a server without live editing');
  registerOthersLiveReader(othersLive);
});

test('a save that is wanted only if nobody else is live: of two pages that come back at once each is somebody else to the other', async () => {
  const p = await page('Two come back');
  for (const other of [owner, mate]) {
    const both = [await comesBack(p.id, owner), await comesBack(p.id, other)];
    const answer = await saveIfAlone('PATCH', `/blocks/${p.block}`, owner, { content: JSON.stringify(outside), baseVersion: p.version });
    assert.equal(answer.status, 412, answer.body);
    for (const ws of both) ws.close();
    while (getRoomClientCount(p.id) > 0) await sleep(5);
  }
});

test('a save that is wanted only if nobody else is live gives no right that the save has not', async () => {
  const p = await page('No more rights');
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'viewer', 'live-rights-guest');
  const a = await connect(p.id, owner);
  for (const who of [viewer, stranger, guest]) {
    const body = { content: JSON.stringify(outside), baseVersion: p.version };
    const plain = await call('PATCH', `/blocks/${p.block}`, who.token, body);
    assert.ok([403, 404].includes(plain.status), plain.body);
    assert.deepEqual(await saveIfAlone('PATCH', `/blocks/${p.block}`, who, body), plain);
  }
  a.ws.close();
});

test('somebody goes live after such a save was let in, but before it replaces the document: it is refused after all', async () => {
  const p = await page('Late arrival');
  const empty = await createPage(app, owner, 'Late arrival, empty', { visibility: 'workspace' });
  const guest = await inviteNewGuest(app, superC, owner, p.id, 'editor', 'live-late-guest');
  const there = [await connect(p.id, mate), await connect(empty, mate)];
  const body = { content: JSON.stringify(outside), baseVersion: p.version };
  try {
    for (const [who, method, url, payload, looks] of [
      [owner, 'PATCH', `/blocks/${p.block}`, body, 1],
      [guest, 'PATCH', `/blocks/${p.block}`, body, 1],
      [owner, 'POST', '/blocks', { pageId: empty, type: 'doc', content: body.content }, 0],
      [guest, 'POST', '/blocks', { pageId: p.id, type: 'doc', content: body.content }, 0],
    ] as const) {
      let asked = 0;
      registerOthersLiveReader((pageId, userId) => (asked += 1) > looks && othersLive(pageId, userId));
      const answer = await saveIfAlone(method, url, who, payload);
      assert.equal(answer.status, 412, answer.body);
      assert.equal(asked, looks + 1);
    }
  } finally {
    registerOthersLiveReader(othersLive);
  }
  assert.equal((await docBlock(p.id))!.version, p.version);
  assert.equal(await docBlock(empty), undefined);
  for (const c of there) {
    assert.deepEqual(c.control, ['ready']);
    c.ws.close();
  }
});

test('a word that arrives between replaceLiveDoc and the commit is shown to nobody; its writer still has it and is told to reload', async () => {
  for (let i = 0; i < 25; i++) {
    const p = await page(`Window ${i}`);
    const a = await connect(p.id, owner);
    const b = await connect(p.id, mate);
    const l: Live = { a, b, seen: () => wordsIn(b.doc.getXmlFragment('default').toString()), stop: () => undefined };
    open.push(l);
    const before = type(a);
    while (!l.seen().has(before)) await sleep(2);
    let word = '';
    await withIdentity(owner.userId, async (tx) => {
      await replaceLiveDoc(p.id, tx);
      word = type(a);
      while (liveState(p.id) !== 'arriving') await sleep(1);
      await sleep(i); // it now waits for the row this transaction has deleted
      await tx.block.update({ where: { id: p.block }, data: { content: JSON.stringify(outside), version: { increment: 1 } } });
    });
    await Promise.all([a.closed, b.closed]);
    assert.ok(a.control.includes('reload'));
    assert.ok(a.doc.getXmlFragment('default').toString().includes(word), 'on the writer’s screen');
    assert.deepEqual([...l.seen()], [before], 'shown to nobody else');
    assert.ok((await history(p.id)).join(' ').includes(before));
    const again = await connect(p.id, owner);
    assert.match(again.doc.getXmlFragment('default').toString(), /from outside/);
    assert.deepEqual([...wordsIn(again.doc.getXmlFragment('default').toString())], [], 'and not in the new document');
    again.ws.close();
    await again.closed;
  }
});

test('a write that is undone: the words that waited for it are taken in', async () => {
  const p = await page('Undone');
  const l = await live(p.id);
  l.stop();
  const save = withIdentity(owner.userId, async (tx) => {
    await replaceLiveDoc(p.id, tx);
    type(l.a);
    while (liveState(p.id) !== 'arriving') await sleep(1);
    throw new Error('changed my mind');
  });
  await assert.rejects(save, /changed my mind/);
  const typed = wordsIn(l.a.doc.getXmlFragment('default').toString());
  while (l.seen().size < typed.size) await sleep(10);
  assert.equal(l.b.ws.readyState, WebSocket.OPEN);
});

test('a word typed in that window is not stored: it is not in the new document either', async () => {
  const p = await page('Window, no stored state');
  const a = await connect(p.id, owner);
  const b = await connect(p.id, mate);
  await settled(p.id, a, b);
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id); // opening a page alone writes it once
  await superC.query(`DELETE FROM page_ydocs WHERE page_id = $1`, [p.id]);
  let runs = 0;
  let word = '';
  await withIdentity(owner.userId, async (tx) => {
    runs += 1;
    await replaceLiveDoc(p.id, tx);
    word = type(a);
    while (liveState(p.id) !== 'arriving') await sleep(1);
    await sleep(100);
    assert.equal(await hasStoredState(p.id), false);
    await tx.block.update({ where: { id: p.block }, data: { content: JSON.stringify(outside), version: { increment: 1 } } });
  });
  assert.equal(runs, 1);
  await Promise.all([a.closed, b.closed]);
  assert.ok(a.doc.getXmlFragment('default').toString().includes(word), 'on the writer’s screen');
  assert.doesNotMatch(b.doc.getXmlFragment('default').toString(), /live\d/);
  const again = await connect(p.id, owner);
  assert.match(again.doc.getXmlFragment('default').toString(), /from outside/);
  assert.doesNotMatch(again.doc.getXmlFragment('default').toString(), /live\d/);
  again.ws.close();
  await again.closed;
});

test('saving for one write waits for another that is under way on the same page, and does not take it for a failure', async () => {
  const p = await page('Two writers');
  const a = await connect(p.id, owner);
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id);
  let answered = false;
  let other: Promise<Answer> | undefined;
  await assert.rejects(withIdentity(owner.userId, async (tx) => {
    await replaceLiveDoc(p.id, tx);
    type(a);
    while (liveState(p.id) !== 'arriving') await sleep(1);
    other = call('GET', `/pages/${p.id}/blocks`, owner.token).finally(() => (answered = true)); // saves first, without a lock
    await sleep(150);
    assert.equal(answered, false);
    throw new Error('changed my mind');
  }), /changed my mind/);
  assert.match((await other!).body, /live\d/, 'the word that waited for both is saved and read');
  a.ws.close();
  await a.closed;
});

test('a word that is being stored when a write from outside takes its turn goes to nobody else, and its writer is told to reload', async () => {
  const p = await page('Its turn');
  const a = await connect(p.id, owner);
  const b = await connect(p.id, mate);
  await settled(p.id, a, b);
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id);
  const row = new pg.Client(SUPER_CFG);
  await row.connect();
  let tries = 0;
  let between = '';
  let beingStored = 0;
  let arrives: Promise<void> | undefined;
  // The page is held only when the word is on its way into the store, as it can be where no session was open for the save.
  registerRoomFlusher(async (pageId, callerId, onSaved) => {
    await flushRoomState(pageId, callerId);
    while (onSaved && beingStored === 0) await sleep(1);
    onSaved?.();
  });
  try {
    await withIdentity(owner.userId, async (tx) => {
      tries += 1;
      if (tries < 3) type(a); // twice there is something to save first; then the write takes its turn
      while (tries < 3 && liveState(p.id) !== 'unsaved') await sleep(1);
      if (tries === 2) {
        // The second save has to wait for the row, and the word arrives while it does: it is stored right after the save.
        await row.query('BEGIN');
        await row.query('SELECT 1 FROM blocks WHERE id = $1 FOR UPDATE', [p.block]);
        setCollabWriterForTest({
          beforeBatchPersist: async () => {
            beingStored += 1;
            while (!replacementEnd(p.id)) await sleep(1);
          },
        });
        const pid = (await row.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        arrives = (async () => {
          while ((await superC.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [pid])).rowCount === 0) await sleep(5);
          between = type(b);
          while ((getRoomForTest(p.id) as never as { pendingBatch: unknown[] }).pendingBatch.length === 0) await sleep(1);
          await row.query('COMMIT');
        })();
      }
      const stored = 'SELECT 1 FROM page_ydocs WHERE page_id = $1 AND position($2::bytea IN state) > 0';
      while (tries === 3 && (await superC.query(stored, [p.id, Buffer.from(between)])).rowCount === 0) await sleep(1);
      await sleep(50); // long enough for the word to be shown to everybody, if it were
      await replaceLiveDoc(p.id, tx);
      await tx.block.update({ where: { id: p.block }, data: { content: JSON.stringify(outside), version: { increment: 1 } } });
    });
    await arrives;
  } finally {
    registerRoomFlusher(flushRoomState);
    setCollabWriterForTest(null);
    await row.end();
  }
  assert.deepEqual([tries, beingStored], [3, 1]);
  await Promise.all([a.closed, b.closed]);
  assert.ok(b.control.includes('reload'));
  assert.ok(b.doc.getXmlFragment('default').toString().includes(between), 'on the writer’s screen');
  assert.ok(!a.doc.getXmlFragment('default').toString().includes(between), 'shown to nobody else');
  assert.match((await docBlock(p.id))!.content, /from outside/);
});

test('three people typing faster than a write can start: from the third try on the session waits and the write gets through', async () => {
  const p = await page('Fast');
  const l = await live(p.id);
  const c = await connect(p.id, mate);
  const everybodyTypes = () => [l.a, l.b, c].forEach((x) => type(x));
  for (let i = 0; i < 8; i += 1) {
    everybodyTypes();
    await sleep(5);
  }
  // Before each new try what is typed is saved, and by then everybody has typed the next word. The tries are counted, not
  // timed: how long one takes is up to the machine. (Typing on by a clock would end at the limit of messages a second.)
  let saves = 0;
  registerRoomFlusher(async (pageId, callerId, onSaved) => {
    saves += 1;
    await flushRoomState(pageId, callerId, onSaved);
    everybodyTypes();
    while (liveState(p.id) === 'saved') await sleep(1);
  });
  const told = noteTrouble();
  const res = await call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), force: true }).finally(() => {
    registerRoomFlusher(flushRoomState);
  });
  const trouble = told();
  assert.equal(res.status, 200, res.body);
  assert.equal(saves, 2, 'the third try is the write');
  assert.deepEqual(trouble, []);
  await Promise.all([l.a.closed, l.b.closed, c.closed]);
  // What somebody else has been shown was accepted, and is in the history. The rest is still on its writer's screen.
  const kept = wordsIn((await history(p.id)).join(' '));
  const text = (x: Client) => wordsIn(x.doc.getXmlFragment('default').toString());
  const [one, two, three] = [text(l.a), text(l.b), text(c)];
  const shown = [...one].filter((w) => two.has(w) || three.has(w)).concat([...two].filter((w) => three.has(w)));
  assert.ok(shown.length >= 10);
  assert.deepEqual(shown.filter((w) => !kept.has(w)), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Edits the server has received but could not store (rooms.ts holdBatch)
// ---------------------------------------------------------------------------------------------------------------------

/** One word stored and shown, one that the server holds because the database would not take it. */
async function held(title: string): Promise<{ p: Page; a: Client; b: Client; word: string }> {
  const p = await page(title);
  const a = await connect(p.id, owner);
  const b = await connect(p.id, mate);
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id); // opening a page alone writes it once
  p.version = (await docBlock(p.id))!.version;
  setCollabWriterForTest({ beforeBatchPersist: down, flushBackoffBaseMs: 30_000 }); // the timer will not help
  const word = type(a);
  while (liveState(p.id) !== 'unsaved') await sleep(2);
  return { p, a, b, word };
}

test('edits held after a failure are saved before a write from outside, or the write is refused', async () => {
  const { p, a, b, word } = await held('Held');
  const write = (extra: object) => call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), ...extra });
  assert.equal((await write({ force: true })).status, 503);
  assert.equal((await write({ baseVersion: p.version })).status, 503);
  assert.doesNotMatch((await call('GET', `/pages/${p.id}/blocks`, owner.token)).body, /live\d/);
  assert.equal((await docBlock(p.id))!.version, p.version);
  type(a);
  await settled(p.id, a); // waits behind the held one
  setCollabWriterForTest({ flushBackoffBaseMs: 30_000 });
  assert.equal((await write({ baseVersion: p.version })).status, 409);
  assert.ok((await docBlock(p.id))!.content.includes(word));
  assert.equal(wordsIn((await docBlock(p.id))!.content).size, 2);
  assert.equal(wordsIn(b.doc.getXmlFragment('default').toString()).size, 2, 'and shown to the others');
  assert.deepEqual([a.ws.readyState, b.ws.readyState], [WebSocket.OPEN, WebSocket.OPEN]);
  a.ws.close();
  b.ws.close();
});

test('the live text is in the document but its stored copy cannot be written: nothing stands in the way of the write', async () => {
  // Saving takes two steps, each committed on its own. Another write from outside can get in between them, and then the
  // copy belongs to a version that is no longer there.
  for (const between of ['nothing', 'another write']) {
    for (const extra of [{ force: true }, 'old version'] as const) {
      const name = `${between} in between, ${JSON.stringify(extra)}`;
      const p = await page(name);
      const l = await live(p.id);
      l.stop();
      while (liveState(p.id) === 'arriving' || l.seen().size < wordsIn(l.a.doc.getXmlFragment('default').toString()).size) await sleep(2);
      let failures = 0;
      setCollabWriterForTest({
        persistYdoc: async (pageId, _state, _sv, version) => {
          if (pageId !== p.id || version <= p.version) return;
          failures += 1;
          if (between === 'another write' && failures === 1) {
            const other = await call('PATCH', `/blocks/${p.block}`, mate.token, { content: JSON.stringify(paragraph('in between')), force: true });
            assert.equal(other.status, 200, other.body);
          }
          throw new Error('doc block version mismatch');
        },
      });
      const res = await call('PATCH', `/blocks/${p.block}`, owner.token, {
        content: JSON.stringify(outside),
        ...(extra === 'old version' ? { baseVersion: p.version } : extra),
      });
      assert.equal(failures, 1, name);
      assert.equal(res.status, extra === 'old version' ? 409 : 200, `${name}: ${res.body}`);
      await assertNothingLost(p.id, l);
      setCollabWriterForTest(null);
    }
  }
});

test('edits held for so long that their senders have to send them again: the write is refused, too', async () => {
  const { p, a, word } = await held('Held for too long');
  setCollabWriterForTest({ beforeBatchPersist: down, flushMaxRetryWindowMs: 0 });
  assert.equal((await call('DELETE', `/blocks/${p.block}`, owner.token)).status, 503);
  await a.closed;
  assert.ok(a.doc.getXmlFragment('default').toString().includes(word), 'its writer still has it');
  assert.equal((await docBlock(p.id))!.version, p.version);
});

/** Two people on a page whose room will restart at the next edit; the words so far are stored, but not in the document. */
async function aboutToRestart(title: string): Promise<{ p: Page; l: Live }> {
  const p = await page(title);
  const l = await live(p.id);
  l.stop();
  await settled(p.id, l.a);
  breakRoomDoc(p.id, l);
  return { p, l };
}

/** The room restarts when it takes in the next edit. */
function breakRoomDoc(pageId: string, l: Live): void {
  const structs = getRoomForTest(pageId)!.doc.store.clients.get(l.a.doc.clientID)!;
  mock.method(structs[0], 'write', () => {
    throw new Error('broken document');
  });
}

test('a room that has to restart while its edits are being saved: saving once saves the stored ones all the same', async () => {
  let refused = 0;
  const p = await page('Restart while saving');
  const l = await live(p.id);
  l.stop();
  await settled(p.id, l.a);
  setCollabWriterForTest({ beforeBatchPersist: () => ((refused += 1), down()), flushBackoffBaseMs: 30_000 });
  type(l.a);
  while (refused === 0) await sleep(1);
  await settled(p.id, l.a); // the edit is held now, and the document breaks when it is taken in
  breakRoomDoc(p.id, l);
  assert.equal(getRoomClientCount(p.id), 2);
  await flushRoomState(p.id);
  const { content } = (await docBlock(p.id))!;
  assert.deepEqual([...l.seen()].filter((w) => !content.includes(w)), []);
});

test('what a restarted room has left behind counts as unsaved until it is written, with nobody on the page', async () => {
  const { p, l } = await aboutToRestart('Restart before');
  type(l.a);
  await Promise.all([l.a.closed, l.b.closed]);
  assert.deepEqual([getRoomClientCount(p.id), liveState(p.id)], [0, 'unsaved']);
  const res = await call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), force: true });
  assert.equal(res.status, 200, res.body);
  await assertNothingLost(p.id, l);
});

test('a room that is being closed for invalid content holds nothing a write could save', async () => {
  const p = await page('Poisoned');
  const l = await live(p.id);
  l.stop();
  (getRoomForTest(p.id) as unknown as { poisoned: boolean }).poisoned = true;
  assert.equal(liveState(p.id), 'saved');
});

test('a write whose page has unsaved live edits after every try is refused; one held for it takes in what arrives late', async () => {
  const id = crypto.randomUUID();
  const tx = { $queryRawUnsafe: async () => [{ caller: '' }] } as never;
  let runs = 0;
  const run = (state: () => LiveState) => {
    runs = 0;
    registerLiveStateReader(state);
    return savingLiveEditsFirst(async () => {
      runs += 1;
      const waiting = replacementEnd(id);
      try {
        await replaceLiveDoc(id, tx);
      } catch (err) {
        assert.equal(replacementEnd(id), waiting, 'a write that starts again does not make the session wait');
        throw err;
      } finally {
        dropPendingInvalidations(tx); // as db.ts does
      }
    });
  };
  await assert.rejects(run(() => 'unsaved'), LiveEditsNotSavedError);
  assert.equal(runs, 6);
  assert.equal(replacementEnd(id), undefined, 'and the session goes on');
  await run(() => 'arriving'); // new edits all the time, every accepted one saved
  assert.equal(runs, 3);
  assert.equal(replacementEnd(id), undefined);
  registerLiveStateReader(undefined as never);
  assert.equal(liveState(id), 'none');
  registerLiveStateReader(readLiveState);
});

test('the database fails for a moment while the session waits for a write: the write saves the held edit and does not wait for itself', async () => {
  const p = await page('Failure while waiting');
  const a = await connect(p.id, owner);
  while (liveState(p.id) !== 'saved') await flushRoomState(p.id);
  const tx = { $queryRawUnsafe: async () => [{ caller: '' }] } as never;
  const words: string[] = [];
  let runs = 0;
  await savingLiveEditsFirst(async () => {
    runs += 1;
    if (runs <= 3) {
      if (runs === 3) {
        setCollabWriterForTest({ checkAccess: down, flushBackoffBaseMs: 30_000 });
        await recheckPageCollabClients(p.id);
      }
      words.push(type(a));
      while (liveState(p.id) !== 'unsaved') await sleep(1);
      setCollabWriterForTest(null);
    }
    try {
      await replaceLiveDoc(p.id, tx);
    } finally {
      dropPendingInvalidations(tx);
    }
  });
  assert.equal(runs, 4);
  const { content } = (await docBlock(p.id))!;
  assert.deepEqual([...wordsIn(content)], words);
  a.ws.close();
  await a.closed;
});

test('a client that writes without a pause (20 times and more) does not freeze the page for the person typing on it', async () => {
  for (const clients of [1, 5]) {
    const p = await page(`Loop of ${clients}`);
    const a = await connect(p.id, owner);
    const b = await connect(p.id, mate);
    const typedAt = new Map<string, number>();
    const waits = new Map<string, number>();
    b.doc.on('update', () => {
      for (const w of wordsIn(b.doc.getXmlFragment('default').toString())) if (!waits.has(w)) waits.set(w, Date.now() - typedAt.get(w)!);
    });
    const timer = setInterval(() => typedAt.set(type(a), Date.now()), 60);
    while (waits.size === 0) await sleep(5);
    await flushRoomState(p.id); // from here on the version the clients know is an old one
    const statuses = new Set<number>();
    await Promise.all(Array.from({ length: clients }, async () => {
      for (let i = 0; i < 20 || typedAt.size < 60; i++) {
        statuses.add((await call('PATCH', `/blocks/${p.block}`, owner.token, { content: JSON.stringify(outside), baseVersion: p.version })).status);
      }
    }));
    clearInterval(timer);
    while (waits.size < typedAt.size) await sleep(5);
    assert.deepEqual([...statuses], [409], 'every save is of an old copy, so the session goes on');
    const longest = Math.max(...waits.values());
    console.log(`longest wait of ${waits.size} words with ${clients} client(s) writing: ${longest} ms`);
    assert.ok(longest < 1_000, `a word waited ${longest} ms`);
    assert.equal(a.ws.readyState, WebSocket.OPEN);
    a.ws.close();
    b.ws.close();
  }
});

test('a save that has to start again sends its mention mail once', async () => {
  const smtp = await startFakeSmtp();
  const names = ['MAIL_HOST', 'MAIL_PORT', 'MAIL_SECURE', 'MAIL_INSECURE_TEST', 'MAIL_USER', 'MAIL_PASSWORD', 'PUBLIC_BASE_URL'];
  const saved = names.map((n) => [n, process.env[n]] as const);
  Object.assign(process.env, {
    MAIL_HOST: smtp.host, MAIL_PORT: String(smtp.port), MAIL_SECURE: 'false', MAIL_INSECURE_TEST: 'true',
    MAIL_USER: 'jotbury-no-reply@example.com', MAIL_PASSWORD: 'not-a-real-password', PUBLIC_BASE_URL: baseWsUrl.replace(/^ws:/, 'http:'), // also the origin live sessions are allowed from
  });
  try {
    const p = await page('Mentioned');
    const l = await live(p.id);
    const mention = { type: 'mention', attrs: { kind: 'user', id: mate.userId, label: 'Mate' } };
    const content = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'for ' }, mention] }] });
    const res = await call('PATCH', `/blocks/${p.block}`, owner.token, { content, force: true });
    assert.equal(res.status, 200, res.body);
    assert.ok((await docBlock(p.id))!.version >= p.version + 2, 'the live words were saved in between, so it ran twice');
    await l.b.closed;
    await flushMailJobs();
    assert.equal(smtp.messages.length, 1);
  } finally {
    for (const [n, v] of saved) if (v === undefined) delete process.env[n]; else process.env[n] = v;
    await smtp.close();
  }
});

/** Notes from now on what the server says went wrong, and every waiting time that is sat out: timers of a second or more,
 *  except the save three seconds after the last edit, for which nobody waits. The result ends it and tells. */
function noteTrouble(): () => unknown[] {
  const trouble: unknown[] = [];
  const { setTimeout: start } = globalThis;
  const timer = (run: () => void, ms = 0) => start(ms < 1_000 || ms === 3_000 ? run : () => (trouble.push(`${ms} ms are over`), run()), ms);
  const spies = [
    mock.method(globalThis, 'setTimeout', timer as typeof setTimeout),
    ...(['warn', 'error'] as const).map((level) => mock.method(console, level, (line: unknown) => void trouble.push(line))),
  ];
  return () => {
    for (const spy of spies) spy.mock.restore();
    return trouble;
  };
}

test('20 writes at once while two people type: no deadlock, no error, nothing lost', async () => {
  const p = await page('Crowd');
  const token = await sharePage(p.id, 'edit');
  const l = await live(p.id);
  const told = noteTrouble();
  const answers = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      const content = JSON.stringify(paragraph(`outside ${i}`));
      switch (i % 5) {
        case 0: return call('PATCH', `/blocks/${p.block}`, owner.token, { content, baseVersion: p.version });
        case 1: return call('PATCH', `/blocks/${p.block}`, mate.token, { content, force: true });
        case 2: return call('PATCH', `/v1/pages/${p.id}/content`, rest, { op: 'insert_after', content: outside.content });
        case 3: return call('POST', `/share/${token}/blocks`, null, { blockId: p.block, position: 'V', type: 'doc', content });
        default: return call('GET', `/pages/${p.id}/blocks`, owner.token);
      }
    }),
  );
  const trouble = told();
  for (const [i, a] of answers.entries()) assert.ok(i % 5 === 0 ? a.status === 409 : a.status === 200, `${i}: ${a.status} ${a.body}`);
  // The database ends a deadlock with an error: that is in an answer or in the log.
  assert.deepEqual(trouble, []);
  await l.b.closed;
  assert.equal(getRoomClientCount(p.id), 0);
  await assertNothingLost(p.id, l);
});
