// Guests and live collaboration (section 10 of the guests design, items 1, 4 and 10): guest tickets follow the
// grant, removal / downgrade / bulk removal hard-close the guest's sockets after commit, a guest-reachable room
// refuses page links, and the projector accepts an 'editor' guest of THAT page only (and only with the flag on).

import { test as nodeTest, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../src/app.ts';
import { closeAllCollabRooms, getRoomForTest, MSG_AWARENESS, MSG_SYNC, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { docJsonToYDoc } from '../src/collab/seed.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  acceptPendingGuestInvite,
  addMember,
  auth,
  createPage,
  inviteNewGuest,
  paragraph,
  registerActor,
  uniq,
  writeDoc,
} from './guests-helpers.ts';
import { withoutFunction } from './helpers/without-function.ts';

process.env.JOTBURY_GUESTS = '1';

const test = (name: string, fn: (t: TestContext) => unknown | Promise<unknown>) => nodeTest(name, { timeout: 30_000 }, fn as never);

let app: App;
let superC: pg.Client;
let baseWsUrl = '';
let owner: Actor;

interface Client {
  ws: WebSocket;
  doc: Y.Doc;
  control: Array<Record<string, unknown>>;
  /** Every awareness state string this socket received, in order. */
  awareness: string[];
  closed: Promise<{ code: number; reason: string }>;
  /** This browser has the page, and the server has dealt with everything the browser answered to that. */
  synced: Promise<void>;
}

/** A change of the rights on a page closes a browser of which something is still on its way (1013, to have it sent again),
 *  and the first thing on its way is the browser's own answer when it joins. */
async function answerDealtWith(pageId: string, ws: WebSocket): Promise<void> {
  const received = new Promise((resolve) => ws.once('pong', resolve)); // comes after everything sent before the ping
  ws.ping();
  await received;
  for (;;) {
    const room = getRoomForTest(pageId) as never as { batchTimer: unknown; batchRunning: boolean; pendingBatch: unknown[] } | null;
    if (!room || room.batchTimer || (!room.batchRunning && room.pendingBatch.length === 0)) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function connect(pageId: string, ticket: string, existing?: Y.Doc): Promise<Client> {
  return new Promise((resolve, reject) => {
    const doc = existing ?? new Y.Doc();
    const control: Array<Record<string, unknown>> = [];
    const awareness: string[] = [];
    const ws = new WebSocket(`${baseWsUrl}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
      headers: { origin: baseWsUrl.replace(/^ws:/, 'http:') },
    });
    ws.binaryType = 'arraybuffer';
    let markSynced: () => void = () => undefined;
    const closed = new Promise<{ code: number; reason: string }>((r) => {
      ws.on('close', (code: number, reason: Buffer) => r({ code, reason: reason.toString('utf8') }));
    });
    const synced = new Promise<void>((r) => {
      markSynced = r;
    }).then(() => Promise.race([answerDealtWith(pageId, ws), closed.then(() => undefined)]));
    const send = (data: Uint8Array) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    };
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'remote') return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      send(encoding.toUint8Array(enc));
    });
    ws.on('message', (raw: Buffer | ArrayBuffer, isBinary: boolean) => {
      if (!isBinary) {
        control.push(JSON.parse(raw.toString()) as Record<string, unknown>);
        return;
      }
      const decoder = decoding.createDecoder(new Uint8Array(raw as ArrayBuffer));
      const type = decoding.readVarUint(decoder);
      if (type === MSG_AWARENESS) {
        const upd = decoding.createDecoder(decoding.readVarUint8Array(decoder));
        const n = decoding.readVarUint(upd);
        for (let i = 0; i < n; i++) {
          decoding.readVarUint(upd);
          decoding.readVarUint(upd);
          awareness.push(decoding.readVarString(upd));
        }
        return;
      }
      if (type !== MSG_SYNC) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      const kind = syncProtocol.readSyncMessage(decoder, enc, doc, 'remote');
      if (encoding.length(enc) > 1) send(encoding.toUint8Array(enc));
      if (kind === syncProtocol.messageYjsSyncStep2) markSynced();
    });
    ws.on('open', () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, doc);
      send(encoding.toUint8Array(enc));
      resolve({ ws, doc, control, awareness, closed, synced });
    });
    ws.on('error', reject);
  });
}

async function ticketFor(actor: Actor, pageId: string): Promise<{ ticket: string; readOnly: boolean }> {
  const res = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(actor.token), payload: { pageId } });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { ticket: string; readOnly: boolean };
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  baseWsUrl = addr.replace(/^http:/, 'ws:');
  owner = await registerActor(app, 'collab-owner');
});

after(async () => {
  await closeAllCollabRooms();
  clearCollabTicketState();
  await app.close();
  await superC.end();
});

test('a viewer guest gets a read-only ticket; removing the grant hard-closes the socket', async () => {
  const p = await createPage(app, owner, 'Collab view');
  await writeDoc(app, owner, p, paragraph('live'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-view');
  const t = await ticketFor(g, p);
  assert.equal(t.readOnly, true);
  const c = await connect(p, t.ticket);
  const ownerSock = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(Promise.all([c.synced, ownerSock.synced]), 5000, 'sync');
  const del = await app.inject({ method: 'DELETE', url: `/pages/${p}/access/grants/${g.userId}`, headers: auth(owner.token) });
  assert.equal(del.statusCode, 200);
  const closed = await within(c.closed, 3000, 'close after removal');
  assert.equal(closed.code, 4003);
  assert.equal(ownerSock.ws.readyState, WebSocket.OPEN, 'other people in the room stay connected');
  ownerSock.ws.close();
  const again = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(g.token), payload: { pageId: p } });
  assert.equal(again.statusCode, 404);
});

test('a downgrade hard-closes an editor guest\'s socket; bulk removal closes every page', async () => {
  const p1 = await createPage(app, owner, 'Collab edit 1');
  const p2 = await createPage(app, owner, 'Collab edit 2');
  await writeDoc(app, owner, p1, paragraph('one'));
  await writeDoc(app, owner, p2, paragraph('two'));
  const g = await inviteNewGuest(app, superC, owner, p1, 'editor', 'c-edit');
  const add2 = await app.inject({ method: 'POST', url: `/pages/${p2}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'editor' } });
  assert.equal(add2.statusCode, 200, add2.body);
  assert.equal((await acceptPendingGuestInvite(app, g, p2)).statusCode, 200);
  const t1 = await ticketFor(g, p1);
  assert.equal(t1.readOnly, false);
  const c1 = await connect(p1, t1.ticket);
  await within(c1.synced, 5000, 'sync p1');
  const down = await app.inject({
    method: 'PUT',
    url: `/pages/${p1}/access/grants`,
    headers: auth(owner.token),
    payload: { userId: g.userId, role: 'viewer' },
  });
  assert.equal(down.statusCode, 200);
  assert.equal((await within(c1.closed, 3000, 'close after downgrade')).code, 4003);
  // Upgrades do not disconnect anyone; the bulk removal closes both pages.
  const c1b = await connect(p1, (await ticketFor(g, p1)).ticket);
  const c2 = await connect(p2, (await ticketFor(g, p2)).ticket);
  await within(Promise.all([c1b.synced, c2.synced]), 5000, 'sync both');
  const rm = await app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${g.userId}`, headers: auth(owner.token) });
  assert.equal(rm.statusCode, 200);
  const [a, b] = await within(Promise.all([c1b.closed, c2.closed]), 3000, 'close after bulk removal');
  assert.equal(a.code, 4003);
  assert.equal(b.code, 4003);
  // Removing someone who is not a guest is a no-op.
  const none = await app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${g.userId}`, headers: auth(owner.token) });
  assert.deepEqual(JSON.parse(none.body), { ok: true, removed: false });
});

test('a guest-reachable room refuses page links: the sender is told and reloaded, nothing is stored', async () => {
  const p = await createPage(app, owner, 'Collab clean');
  await writeDoc(app, owner, p, paragraph('clean'));
  await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-clean');
  const c = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(c.synced, 5000, 'owner sync');
  const frag = c.doc.getXmlFragment('default');
  const el = new Y.XmlElement('pageLink');
  el.setAttribute('pageId', p);
  frag.insert(frag.length, [el]);
  const closed = await within(c.closed, 3000, 'close after refused update');
  assert.equal(closed.code, 4009);
  assert.ok(c.control.some((m) => m.type === 'error' && m.code === 'guest_clean_doc'));
  const stored = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [p]);
  assert.doesNotMatch(stored.rows[0].content, /pageLink/);
});

test('the projector takes an editor guest of THAT page as the actor; a viewer, another page or flag off do not write', async () => {
  const p = await createPage(app, owner, 'Projector');
  const other = await createPage(app, owner, 'Projector other');
  const b = await writeDoc(app, owner, p, paragraph('v1'));
  await writeDoc(app, owner, other, paragraph('o1'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-proj');
  const res = await materializeDocBlock(g.userId, p, JSON.stringify(paragraph('by guest')), b.version);
  assert.equal(res.conflict, false);
  const row = await superC.query(`SELECT content, updated_by, version FROM blocks WHERE id = $1`, [b.id]);
  assert.equal(row.rows[0].updated_by, g.userId);
  // Another page: the guest is not a valid actor and nobody recent is either -> no write.
  await superC.query(`UPDATE blocks SET updated_by = NULL WHERE page_id = $1`, [other]);
  await superC.query(`DELETE FROM page_versions WHERE page_id = $1`, [other]);
  const ob = await superC.query(`SELECT version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [other]);
  const res2 = await materializeDocBlock(g.userId, other, JSON.stringify(paragraph('nope')), ob.rows[0].version);
  assert.equal(res2.conflict, true);
  // Flag off: the guest is no longer a valid actor.
  await superC.query(`UPDATE blocks SET updated_by = NULL WHERE page_id = $1`, [p]);
  await superC.query(`DELETE FROM page_versions WHERE page_id = $1`, [p]);
  delete process.env.JOTBURY_GUESTS;
  try {
    const res3 = await materializeDocBlock(g.userId, p, JSON.stringify(paragraph('flag off')), row.rows[0].version);
    assert.equal(res3.conflict, true);
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
  const final = await superC.query(`SELECT content FROM blocks WHERE id = $1`, [b.id]);
  assert.match(final.rows[0].content, /by guest/);
});

test('revocation never depends on a revalidation round trip: an erroring access check still closes the socket', async () => {
  const p = await createPage(app, owner, 'Collab error path');
  await writeDoc(app, owner, p, paragraph('e'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-err');
  const c = await connect(p, (await ticketFor(g, p)).ticket);
  await within(c.synced, 5000, 'sync');
  // From now on every revalidation fails (database hiccup); the existing recheck only drops write access on error.
  setCollabWriterForTest({
    checkAccess: async () => {
      throw new Error('revalidation failed');
    },
  });
  try {
    const del = await app.inject({ method: 'DELETE', url: `/pages/${p}/access/grants/${g.userId}`, headers: auth(owner.token) });
    assert.equal(del.statusCode, 200);
    assert.equal((await within(c.closed, 3000, 'close despite revalidation error')).code, 4003);
  } finally {
    setCollabWriterForTest(null);
  }
});

test('re-inviting an existing guest with a lower role through the guest invite route hard-closes their socket', async () => {
  const p = await createPage(app, owner, 'Collab reinvite');
  await writeDoc(app, owner, p, paragraph('r'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-reinv');
  // An upgrade (or same role) through the invite route leaves the socket alone.
  const c = await connect(p, (await ticketFor(g, p)).ticket);
  await within(c.synced, 5000, 'sync');
  const same = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'editor' } });
  assert.equal(same.statusCode, 200, same.body);
  assert.equal((await acceptPendingGuestInvite(app, g, p)).statusCode, 200);
  // Every revalidation fails from here on, so only the synchronous hard close can end the socket (section 10, item 10).
  setCollabWriterForTest({
    checkAccess: async () => {
      throw new Error('revalidation failed');
    },
  });
  try {
    const down = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'viewer' } });
    assert.equal(down.statusCode, 200, down.body);
    assert.equal((await acceptPendingGuestInvite(app, g, p)).statusCode, 200, 'the guest accepts the lower-role invite');
    assert.equal((await within(c.closed, 3000, 'close after downgrade through the invite route')).code, 4003);
  } finally {
    setCollabWriterForTest(null);
  }
  const t = await ticketFor(g, p);
  assert.equal(t.readOnly, true, 'the new ticket is read-only');
});

// Review findings 2026-11-28.

async function storedDoc(pageId: string): Promise<string> {
  const r = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [pageId]);
  return r.rows[0].content as string;
}

test('a guest-reachable room resumes the stored Y document: a client reconnecting after a restart does not duplicate the page', async () => {
  const p = await createPage(app, owner, 'Collab reconnect');
  await writeDoc(app, owner, p, paragraph('hello'));
  await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-reconn');
  const c = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(c.synced, 5000, 'first sync');
  await closeAllCollabRooms();
  await within(c.closed, 3000, 'closed by restart');
  const again = await connect(p, (await ticketFor(owner, p)).ticket, c.doc);
  await within(again.synced, 5000, 'resync');
  await new Promise((r) => setTimeout(r, 300));
  again.ws.close();
  await within(again.closed, 3000, 'client close');
  await closeAllCollabRooms();
  const text = c.doc.getXmlFragment('default').toString();
  assert.equal(text.match(/hello/g)?.length, 1, `client doc: ${text}`);
  assert.equal((await storedDoc(p)).match(/hello/g)?.length, 1);
});

test('with JOTBURY_GUESTS off a page with leftover guest data edits in collab exactly like main', async () => {
  const p = await createPage(app, owner, 'Collab flag off');
  await writeDoc(app, owner, p, paragraph('off'));
  await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-off');
  await closeAllCollabRooms();
  delete process.env.JOTBURY_GUESTS;
  try {
    const c = await connect(p, (await ticketFor(owner, p)).ticket);
    await within(c.synced, 5000, 'sync');
    const frag = c.doc.getXmlFragment('default');
    const el = new Y.XmlElement('pageLink');
    el.setAttribute('pageId', p);
    frag.insert(frag.length, [el]);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(c.ws.readyState, WebSocket.OPEN, 'not kicked');
    assert.ok(!c.control.some((m) => m.code === 'guest_clean_doc'));
    c.ws.close();
    await within(c.closed, 3000, 'client close');
    await closeAllCollabRooms();
    assert.match(await storedDoc(p), /pageLink/);
  } finally {
    process.env.JOTBURY_GUESTS = '1';
  }
});

test('once the last guest is removed, members in a live room can add page links again', async () => {
  const p = await createPage(app, owner, 'Collab unreachable');
  await writeDoc(app, owner, p, paragraph('u'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-unreach');
  const c = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(c.synced, 5000, 'sync');
  const del = await app.inject({ method: 'DELETE', url: `/pages/${p}/access/grants/${g.userId}`, headers: auth(owner.token) });
  assert.equal(del.statusCode, 200);
  const frag = c.doc.getXmlFragment('default');
  const el = new Y.XmlElement('pageLink');
  el.setAttribute('pageId', p);
  frag.insert(frag.length, [el]);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(c.ws.readyState, WebSocket.OPEN, 'not kicked');
  c.ws.close();
  await within(c.closed, 3000, 'client close');
  await closeAllCollabRooms();
  assert.match(await storedDoc(p), /pageLink/);
});

test('a socket that joins while its access is being revoked is rechecked at once, not after the 15s interval', async () => {
  const p = await createPage(app, owner, 'Collab join race');
  await writeDoc(app, owner, p, paragraph('j'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-join');
  const t = await ticketFor(g, p);
  // The route's own access check passes; the grant is gone by the time the client is in the room.
  setCollabWriterForTest({ checkAccess: async () => ({ allowed: false, canWrite: false }) });
  try {
    const c = await connect(p, t.ticket);
    assert.equal((await within(c.closed, 3000, 'closed right after joining')).code, 4003);
  } finally {
    setCollabWriterForTest(null);
  }
});

test('if the guest-reachability re-read fails, the room keeps refusing page links (fail closed)', async () => {
  const p = await createPage(app, owner, 'Collab reread error');
  await writeDoc(app, owner, p, paragraph('f'));
  await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-reread');
  const c = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(c.synced, 5000, 'sync');
  await withoutFunction('page_has_guest_access', 'refused', async () => {
    const frag = c.doc.getXmlFragment('default');
    const el = new Y.XmlElement('pageLink');
    el.setAttribute('pageId', p);
    frag.insert(frag.length, [el]);
    assert.equal((await within(c.closed, 3000, 'close after refused update')).code, 4009);
  });
  assert.doesNotMatch(await storedDoc(p), /pageLink/);
});

function sendAwareness(c: Client, clock: number, cursor: unknown = null): void {
  const upd = encoding.createEncoder();
  encoding.writeVarUint(upd, 1);
  encoding.writeVarUint(upd, c.doc.clientID);
  encoding.writeVarUint(upd, clock);
  encoding.writeVarString(upd, JSON.stringify({ user: { name: 'spoofed' }, cursor }));
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_AWARENESS);
  encoding.writeVarUint8Array(enc, encoding.toUint8Array(upd));
  c.ws.send(encoding.toUint8Array(enc));
}

function gateRoomLoad(pageId: string): { atGate: Promise<void>; open: () => void } {
  let reached: () => void = () => undefined;
  let open: () => void = () => undefined;
  const atGate = new Promise<void>((r) => {
    reached = r;
  });
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let first = true;
  setCollabWriterForTest({
    afterRoomStateLoad: async (pid) => {
      if (pid !== pageId || !first) return;
      first = false;
      reached();
      await gate;
    },
  });
  return { atGate, open };
}

test('a first guest grant that commits while the room is loading still makes the room refuse page links; the guest never sees one', async () => {
  const p = await createPage(app, owner, 'Collab load race');
  await writeDoc(app, owner, p, paragraph('lr'));
  const g = await registerActor(app, 'c-loadrace');
  const { atGate, open } = gateRoomLoad(p);
  let m: Client;
  try {
    m = await connect(p, (await ticketFor(owner, p)).ticket);
    await within(atGate, 5000, 'room load reached the gate');
    const share = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'viewer' } });
    assert.equal(share.statusCode, 200, share.body);
    assert.equal((await acceptPendingGuestInvite(app, g, p)).statusCode, 200);
    open();
    await within(m.synced, 5000, 'member sync');
  } finally {
    setCollabWriterForTest(null);
  }
  const gs = await connect(p, (await ticketFor(g, p)).ticket);
  await within(gs.synced, 5000, 'guest sync');
  const frag = m.doc.getXmlFragment('default');
  const el = new Y.XmlElement('pageLink');
  el.setAttribute('pageId', p);
  frag.insert(frag.length, [el]);
  assert.equal((await within(m.closed, 3000, 'member refused')).code, 4009);
  await new Promise((r) => setTimeout(r, 300));
  assert.doesNotMatch(gs.doc.getXmlFragment('default').toString(), /pageLink/, 'the guest never received the link');
  gs.ws.close();
  await within(gs.closed, 3000, 'guest close');
  await closeAllCollabRooms();
  assert.doesNotMatch(await storedDoc(p), /pageLink/);
});

test('a guest invite that commits without reaching this process (no room invalidation) still makes the room refuse page links', async () => {
  const p = await createPage(app, owner, 'Collab no invalidation');
  await writeDoc(app, owner, p, paragraph('ni'));
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(m.synced, 5000, 'sync');
  await superC.query(
    `INSERT INTO invites (id, workspace_id, email, role, token, expires_at, created_by, kind, page_id, page_role)
     VALUES (gen_random_uuid()::text, $1, $2, 'viewer', $3, now() + interval '1 day', $4, 'guest', $5, 'viewer')`,
    [owner.workspaceId, `other-proc-${Date.now()}@example.com`, `tok-${Date.now()}-${Math.random()}`, owner.userId, p],
  );
  const frag = m.doc.getXmlFragment('default');
  const el = new Y.XmlElement('pageLink');
  el.setAttribute('pageId', p);
  frag.insert(frag.length, [el]);
  assert.equal((await within(m.closed, 3000, 'refused on the re-read')).code, 4009);
  await closeAllCollabRooms();
  assert.doesNotMatch(await storedDoc(p), /pageLink/);
});

test('a REST write that lands while the room is loading is not lost: the load is repeated', async () => {
  const p = await createPage(app, owner, 'Collab stale load');
  await writeDoc(app, owner, p, paragraph('old'));
  const { atGate, open } = gateRoomLoad(p);
  let m: Client;
  try {
    m = await connect(p, (await ticketFor(owner, p)).ticket);
    await within(atGate, 5000, 'room load reached the gate');
    await writeDoc(app, owner, p, paragraph('fresh'));
    open();
    await within(m.synced, 5000, 'sync');
  } finally {
    setCollabWriterForTest(null);
  }
  const text = m.doc.getXmlFragment('default').toString();
  assert.match(text, /fresh/, `room doc: ${text}`);
  m.ws.close();
  await within(m.closed, 3000, 'client close');
  await closeAllCollabRooms();
});

test('awareness sent to a guest socket carries no member user ids; members still get real ids', async () => {
  const p = await createPage(app, owner, 'Collab awareness');
  await writeDoc(app, owner, p, paragraph('aw'));
  const member = await registerActor(app, 'c-aw-member');
  await addMember(app, owner, member, 'editor');
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-aw');
  const o = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(o.synced, 5000, 'owner sync');
  sendAwareness(o, 1);
  await new Promise((r) => setTimeout(r, 200));
  const gs = await connect(p, (await ticketFor(g, p)).ticket);
  await within(gs.synced, 5000, 'guest sync');
  // A second guest: one guest-safe frame is built per broadcast and shared.
  const g2 = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-aw2');
  const gs2 = await connect(p, (await ticketFor(g2, p)).ticket);
  await within(gs2.synced, 5000, 'guest 2 sync');
  const m2 = await connect(p, (await ticketFor(member, p)).ticket);
  await within(m2.synced, 5000, 'member sync');
  sendAwareness(m2, 1);
  await new Promise((r) => setTimeout(r, 300));
  m2.ws.close();
  await within(m2.closed, 3000, 'member close');
  await new Promise((r) => setTimeout(r, 300));

  const guestSeen = gs.awareness.join('\n');
  assert.ok(gs.awareness.some((st) => st.includes(owner.name)), `guest sees the owner's presence: ${guestSeen}`);
  assert.ok(gs.awareness.some((st) => st.includes(member.name)), `guest sees the member's presence: ${guestSeen}`);
  assert.ok(!guestSeen.includes(owner.userId), 'no owner id on the guest socket');
  assert.ok(!guestSeen.includes(member.userId), 'no member id on the guest socket');
  assert.ok(gs.awareness.includes('null'), 'the guest is told when a peer leaves');
  const guest2Seen = gs2.awareness.join('\n');
  assert.ok(gs2.awareness.some((st) => st.includes(member.name)), `guest 2 sees the member: ${guest2Seen}`);
  assert.ok(!guest2Seen.includes(member.userId) && !guest2Seen.includes(owner.userId), 'no member ids on guest 2');
  assert.ok(o.awareness.some((st) => st.includes(member.userId)), 'members keep receiving real ids, as on main');
  gs.ws.close();
  gs2.ws.close();
  o.ws.close();
  await within(Promise.all([gs.closed, gs2.closed, o.closed]), 3000, 'close');
  await closeAllCollabRooms();
});

test('the cursor of somebody who may only read is passed on to nobody: the editor keeps the place of whoever has one', async () => {
  const p = await createPage(app, owner, 'Collab cursors');
  await writeDoc(app, owner, p, paragraph('cu'));
  const head = { type: null, tname: 'default', item: null, assoc: 0 };
  const cursor = { anchor: head, head };
  const reader = await registerActor(app, 'c-cu-reader');
  await addMember(app, owner, reader, 'viewer');
  const writer = await registerActor(app, 'c-cu-writer');
  await addMember(app, owner, writer, 'editor');
  const guest = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-cu-guest');
  const o = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(o.synced, 5000, 'owner sync');
  const seen = async (name: string) => {
    for (let i = 0; i < 100 && !o.awareness.some((state) => state.includes(name)); i++) await new Promise((r) => setTimeout(r, 20));
    return o.awareness.filter((state) => state.includes(name)).map((state) => (JSON.parse(state) as { cursor?: unknown }).cursor);
  };
  const others: Client[] = [];
  for (const [person, passedOn] of [[reader, undefined], [guest, undefined], [writer, cursor]] as const) {
    const c = await connect(p, (await ticketFor(person, p)).ticket);
    await within(c.synced, 5000, 'sync');
    sendAwareness(c, 1, cursor);
    assert.deepEqual(await seen(person.name), [passedOn], person.name);
    others.push(c);
  }
  for (const c of [...others, o]) c.ws.close();
  await within(Promise.all([...others, o].map((c) => c.closed)), 3000, 'close');
  await closeAllCollabRooms();
});

// ---------------------------------------------------------------------------------------------------------------
// Third review round (2026-11-28). Each test failed before its fix.
// ---------------------------------------------------------------------------------------------------------------

function typeParagraph(c: Client, text: string): void {
  const frag = c.doc.getXmlFragment('default');
  c.doc.transact(() => {
    const para = new Y.XmlElement('paragraph');
    frag.insert(frag.length, [para]);
    const t = new Y.XmlText();
    para.insert(0, [t]);
    t.insert(0, text);
  });
}

async function docVersion(pageId: string): Promise<number> {
  const r = await superC.query(`SELECT version FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [pageId]);
  return r.rows[0].version as number;
}

test('a stored Y state holding a page link (written back after the first-guest rebuild) is never served on a guest-reachable page', async () => {
  const p = await createPage(app, owner, 'Collab stale link state');
  const secret = await createPage(app, owner, 'Collab stale link target');
  await writeDoc(app, owner, p, paragraph('base'));
  const gActor = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-stale');
  await closeAllCollabRooms();
  // The end state of the race: the grant committed against a clean block and deleted page_ydocs, then a batch that
  // had read "not guest-reachable" persisted its state (with the link) at the unchanged block version.
  const raced = docJsonToYDoc({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'base' }] },
      { type: 'pageLink', attrs: { pageId: secret } },
    ],
  });
  const state = Y.encodeStateAsUpdate(raced);
  await superC.query(`SELECT public.collab_system_upsert_ydoc($1::text, $2::bytea, $3::bytea, $4::integer, $5::integer)`, [
    p,
    Buffer.from(state),
    Buffer.from(Y.encodeStateVector(raced)),
    await docVersion(p),
    state.byteLength,
  ]);
  const gs = await connect(p, (await ticketFor(gActor, p)).ticket);
  await within(gs.synced, 5000, 'guest sync');
  const seen = gs.doc.getXmlFragment('default').toString();
  assert.doesNotMatch(seen, /pageLink|pagelink/i, `the guest was served: ${seen}`);
  assert.ok(!seen.includes(secret), 'no private page id reaches the guest');
  assert.match(seen, /base/);
  gs.ws.close();
  await within(gs.closed, 3000, 'guest close');
  await closeAllCollabRooms();
  const stored = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [p]);
  if (stored.rowCount) {
    const d = new Y.Doc();
    Y.applyUpdate(d, new Uint8Array(stored.rows[0].state as Buffer));
    assert.ok(!d.getXmlFragment('default').toString().includes(secret), 'the raced state is gone from page_ydocs');
  }
});

test('a first guest share writes accepted live edits to the page first: a collaborator\'s unmaterialised paragraph survives', async () => {
  const p = await createPage(app, owner, 'Collab flush on share');
  await writeDoc(app, owner, p, paragraph('before'));
  const g = await registerActor(app, 'c-flush');
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(m.synced, 5000, 'member sync');
  typeParagraph(m, 'typed live');
  await new Promise((r) => setTimeout(r, 300)); // accepted and persisted to page_ydocs, not yet materialised (3 s)
  const share = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'viewer' } });
  assert.equal(share.statusCode, 200, share.body);
  assert.match(await storedDoc(p), /typed live/, 'the live edit reached the doc block before the rebuild');
  await within(m.closed, 3000, 'member reloaded by the rebuild');
  const again = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(again.synced, 5000, 'resync');
  assert.match(again.doc.getXmlFragment('default').toString(), /typed live/);
  again.ws.close();
  await within(again.closed, 3000, 'close');
  await closeAllCollabRooms();
});

test('if the live edits cannot be written, a guest share is refused (409) instead of discarding them; a member grant is unaffected', async () => {
  const p = await createPage(app, owner, 'Collab flush fails');
  await writeDoc(app, owner, p, paragraph('pre'));
  const existingGuest = await inviteNewGuest(app, superC, owner, await createPage(app, owner, 'Collab flush other'), 'viewer', 'c-flushg');
  const member = await registerActor(app, 'c-flushm');
  await addMember(app, owner, member, 'editor');
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(m.synced, 5000, 'member sync');
  typeParagraph(m, 'unsaved words');
  await new Promise((r) => setTimeout(r, 300));
  setCollabWriterForTest({
    materializeDoc: async () => {
      throw new Error('projector down');
    },
    roomIdleCloseMs: 1,
    flushMaxRetryWindowMs: 0,
  });
  try {
    const email = `c-flush-new-${Date.now()}@example.com`;
    const invite = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email, role: 'viewer' } });
    assert.equal(invite.statusCode, 409, invite.body);
    assert.equal((await superC.query(`SELECT 1 FROM invites WHERE email = $1`, [email])).rowCount, 0, 'no invite was created');
    const put = await app.inject({
      method: 'PUT',
      url: `/pages/${p}/access/grants`,
      headers: auth(owner.token),
      payload: { userId: existingGuest.userId, role: 'viewer' },
    });
    assert.equal(put.statusCode, 409, put.body);
    const memberGrant = await app.inject({
      method: 'PUT',
      url: `/pages/${p}/access/grants`,
      headers: auth(owner.token),
      payload: { userId: member.userId, role: 'viewer' },
    });
    assert.equal(memberGrant.statusCode, 200, memberGrant.body);
    assert.equal(m.ws.readyState, WebSocket.OPEN, 'the room was not torn down');
    // The room closes with the projector still down: its edits are parked as a pending projection. A share is still
    // refused while that projection cannot be written, and goes through (writing it) once it can.
    m.ws.close();
    await within(m.closed, 3000, 'client close');
    await waitFor(async () => getRoomForTest(p) === null, 'the room closes');
    const parked = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email, role: 'viewer' } });
    assert.equal(parked.statusCode, 409, parked.body);
  } finally {
    setCollabWriterForTest(null);
  }
  const email2 = `c-flush-ok-${Date.now()}@example.com`;
  const ok = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: email2, role: 'viewer' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.match(await storedDoc(p), /unsaved words/, 'the parked projection was written before the rebuild');
});

function countRoomLoads(pageId: string, onLoad: () => Promise<void>): { count: () => number } {
  let n = 0;
  setCollabWriterForTest({
    afterRoomStateLoad: async (pid) => {
      if (pid !== pageId) return;
      n += 1;
      await onLoad();
    },
  });
  return { count: () => n };
}

test('with JOTBURY_GUESTS off an invalidation during a room load does nothing, exactly as on main: the room loads once', async () => {
  const p = await createPage(app, owner, 'Collab flag-off load');
  await writeDoc(app, owner, p, paragraph('one'));
  let wrote = false;
  const loads = countRoomLoads(p, async () => {
    if (wrote) return;
    wrote = true;
    await writeDoc(app, owner, p, paragraph('two'));
  });
  delete process.env.JOTBURY_GUESTS;
  try {
    const m = await connect(p, (await ticketFor(owner, p)).ticket);
    await within(m.synced, 5000, 'sync');
    assert.equal(loads.count(), 1);
    m.ws.close();
    await within(m.closed, 3000, 'close');
  } finally {
    process.env.JOTBURY_GUESTS = '1';
    setCollabWriterForTest(null);
  }
  await closeAllCollabRooms();
});

test('external writes that keep landing during room loads cannot stall the join: the load is repeated at most three times', async () => {
  const p = await createPage(app, owner, 'Collab load storm');
  await writeDoc(app, owner, p, paragraph('s0'));
  let i = 0;
  const loads = countRoomLoads(p, async () => {
    i += 1;
    await writeDoc(app, owner, p, paragraph(`s${i}`));
  });
  try {
    const m = await connect(p, (await ticketFor(owner, p)).ticket);
    await within(m.synced, 5000, 'the join finishes');
    assert.equal(loads.count(), 3);
    m.ws.close();
    await within(m.closed, 3000, 'close');
  } finally {
    setCollabWriterForTest(null);
  }
  await closeAllCollabRooms();
});

// ---------------------------------------------------------------------------------------------------------------
// Fourth review round (2026-11-28).
// ---------------------------------------------------------------------------------------------------------------

test('a guest removed while their socket is joining gets no page content: the join re-check runs before anything is sent', async () => {
  const p = await createPage(app, owner, 'Collab join revoke');
  await writeDoc(app, owner, p, paragraph('secret words'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-joinrev');
  const ticket = (await ticketFor(g, p)).ticket;
  const { atGate, open } = gateRoomLoad(p);
  let c: Client;
  try {
    c = await connect(p, ticket);
    await within(atGate, 5000, 'room load reached the gate');
    const rm = await app.inject({ method: 'DELETE', url: `/workspaces/${owner.workspaceId}/guests/${g.userId}`, headers: auth(owner.token) });
    assert.equal(rm.statusCode, 200, rm.body);
    open();
    assert.equal((await within(c.closed, 5000, 'refused')).code, 4003);
  } finally {
    setCollabWriterForTest(null);
  }
  assert.doesNotMatch(c.doc.getXmlFragment('default').toString(), /secret words/, 'no document reached the removed guest');
  assert.ok(!c.control.some((m) => m.type === 'ready'), 'the socket was never made ready');
  await closeAllCollabRooms();
});

test('a guest join whose re-check errors, or whose credentials changed, is refused with nothing sent', async () => {
  const p = await createPage(app, owner, 'Collab join recheck branches');
  await writeDoc(app, owner, p, paragraph('hidden'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-joinbr');
  for (const [code, checkAccess] of [
    [1013, async () => {
      throw new Error('db down');
    }],
    [4003, async () => ({ allowed: true, canWrite: false, credentialEpoch: 'another-password' })],
  ] as const) {
    const ticket = (await ticketFor(g, p)).ticket;
    setCollabWriterForTest({ checkAccess });
    try {
      const c = await connect(p, ticket);
      assert.equal((await within(c.closed, 5000, 'refused')).code, code);
      assert.doesNotMatch(c.doc.getXmlFragment('default').toString(), /hidden/);
    } finally {
      setCollabWriterForTest(null);
    }
  }
  await closeAllCollabRooms();
});

test('upgrading a guest through the share box or by accepting a higher-role invite makes their open socket writable at once', async () => {
  const p = await createPage(app, owner, 'Collab upgrade');
  await writeDoc(app, owner, p, paragraph('up'));
  const g = await inviteNewGuest(app, superC, owner, p, 'viewer', 'c-up');
  const t = await ticketFor(g, p);
  assert.equal(t.readOnly, true);
  const c = await connect(p, t.ticket);
  await within(c.synced, 5000, 'sync');
  const up = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g.email, role: 'editor' } });
  assert.equal(up.statusCode, 200, up.body);
  assert.equal(JSON.parse(up.body).kind, 'invited');
  // The share box invites; the guest's acceptance applies the higher role.
  const upTok = (
    await superC.query<{ token: string }>(
      `SELECT token FROM invites WHERE lower(email) = lower($1) AND page_id = $2 AND accepted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [g.email, p],
    )
  ).rows[0].token;
  const upAcc = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(g.token), payload: { token: upTok } });
  assert.equal(upAcc.statusCode, 200, upAcc.body);
  // The periodic recheck is 15 s away; the upgrade itself must flip the socket (well within a second).
  await waitFor(async () => c.control.some((m) => m.type === 'readOnly' && m.readOnly === false), 'readOnly:false after the share-box upgrade', 1000);
  c.ws.close();
  await within(c.closed, 3000, 'close');

  // Accepting an invite that raises an existing grant does the same.
  const down = await app.inject({ method: 'PUT', url: `/pages/${p}/access/grants`, headers: auth(owner.token), payload: { userId: g.userId, role: 'viewer' } });
  assert.equal(down.statusCode, 200, down.body);
  const c2 = await connect(p, (await ticketFor(g, p)).ticket);
  await within(c2.synced, 5000, 'sync again');
  const token = `tok-up-${Date.now()}-${Math.random()}`;
  await superC.query(
    `INSERT INTO invites (id, workspace_id, email, role, token, expires_at, created_by, kind, page_id, page_role)
     VALUES (gen_random_uuid()::text, $1, $2, 'viewer', $3, now() + interval '1 day', $4, 'guest', $5, 'editor')`,
    [owner.workspaceId, g.email, token, owner.userId, p],
  );
  const acc = await app.inject({ method: 'POST', url: '/guest-invites/accept', headers: auth(g.token), payload: { token } });
  assert.equal(acc.statusCode, 200, acc.body);
  await waitFor(async () => c2.control.some((m) => m.type === 'readOnly' && m.readOnly === false), 'readOnly:false after the accept upgrade', 1000);
  c2.ws.close();
  await within(c2.closed, 3000, 'close');
  await closeAllCollabRooms();
});

/** Hold the guest cap lock of owner's workspace from another session, so a share blocks inside its transaction. */
async function holdShareLock(): Promise<{ release: () => Promise<void> }> {
  const c = new pg.Client(SUPER_CFG);
  await c.connect();
  await c.query('BEGIN');
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('guestcap:' || $1::text, 0))`, [owner.workspaceId]);
  return {
    release: async () => {
      await c.query('COMMIT');
      await c.end();
    },
  };
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('collab edits accepted between the pre-share flush and the share commit are written, not discarded', async () => {
  const p = await createPage(app, owner, 'Collab late edit');
  await writeDoc(app, owner, p, paragraph('before'));
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(m.synced, 5000, 'member sync');
  typeParagraph(m, 'flushed words');
  await new Promise((r) => setTimeout(r, 300));
  const lock = await holdShareLock();
  let share: Promise<{ statusCode: number; body: string }>;
  try {
    share = app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: `c-late-${uniq()}@example.com`, role: 'viewer' } });
    await waitFor(async () => /flushed words/.test(await storedDoc(p)), 'the pre-share flush');
    typeParagraph(m, 'late words');
    await new Promise((r) => setTimeout(r, 300)); // accepted and persisted while the share waits on its lock
  } finally {
    await lock.release();
  }
  const res = await share!;
  assert.equal(res.statusCode, 200, res.body);
  await within(m.closed, 3000, 'member reloaded by the rebuild');
  const again = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(again.synced, 5000, 'resync');
  assert.match(again.doc.getXmlFragment('default').toString(), /late words/);
  assert.match(await storedDoc(p), /late words/);
  again.ws.close();
  await within(again.closed, 3000, 'close');
  await closeAllCollabRooms();
});

test('a late page link accepted before the first guest share commits is not written to the now guest-reachable page', async () => {
  const p = await createPage(app, owner, 'Collab late link');
  await writeDoc(app, owner, p, paragraph('plain'));
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(m.synced, 5000, 'member sync');
  const lock = await holdShareLock();
  let share: Promise<{ statusCode: number; body: string }>;
  try {
    share = app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: `c-latelink-${uniq()}@example.com`, role: 'viewer' } });
    await new Promise((r) => setTimeout(r, 200));
    const frag = m.doc.getXmlFragment('default');
    const el = new Y.XmlElement('pageLink');
    el.setAttribute('pageId', p);
    frag.insert(frag.length, [el]);
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await lock.release();
  }
  assert.equal((await share!).statusCode, 200);
  await within(m.closed, 3000, 'member reloaded');
  const again = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(again.synced, 5000, 'resync');
  assert.doesNotMatch(await storedDoc(p), /pageLink/);
  assert.doesNotMatch(again.doc.getXmlFragment('default').toString(), /pageLink/);
  again.ws.close();
  await within(again.closed, 3000, 'close');
  await closeAllCollabRooms();
});

test('a failed pre-share flush does not block changing an existing guest on an already guest-reachable page', async () => {
  const p = await createPage(app, owner, 'Collab flush downgrade');
  await writeDoc(app, owner, p, paragraph('pre'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-flushdown');
  const g2 = await registerActor(app, 'c-flushdown2');
  assert.equal((await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g2.email, role: 'editor' } })).statusCode, 200);
  assert.equal((await acceptPendingGuestInvite(app, g2, p)).statusCode, 200);
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  await within(m.synced, 5000, 'member sync');
  typeParagraph(m, 'unsaved');
  await new Promise((r) => setTimeout(r, 300));
  setCollabWriterForTest({
    materializeDoc: async () => {
      throw new Error('projector down');
    },
  });
  try {
    const put = await app.inject({ method: 'PUT', url: `/pages/${p}/access/grants`, headers: auth(owner.token), payload: { userId: g.userId, role: 'viewer' } });
    assert.equal(put.statusCode, 200, put.body);
    const viaShare = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: g2.email, role: 'viewer' } });
    assert.equal(viaShare.statusCode, 200, viaShare.body);
    assert.equal((await acceptPendingGuestInvite(app, g2, p)).statusCode, 200);
    const invite = await app.inject({ method: 'POST', url: `/pages/${p}/guests`, headers: auth(owner.token), payload: { email: `c-flushdown-new-${uniq()}@example.com`, role: 'viewer' } });
    assert.equal(invite.statusCode, 200, invite.body);
    assert.equal(m.ws.readyState, WebSocket.OPEN, 'nothing was rebuilt, so the room stays');
  } finally {
    setCollabWriterForTest(null);
  }
  const roles = await superC.query(`SELECT user_id, role FROM page_permissions WHERE page_id = $1 AND user_id = ANY($2)`, [p, [g.userId, g2.userId]]);
  assert.deepEqual(roles.rows.map((r) => r.role).sort(), ['viewer', 'viewer']);
  m.ws.close();
  await within(m.closed, 3000, 'close');
  await closeAllCollabRooms();
});

// review pass 1 (HIGH): an editor guest's edit that passed the room's in-memory check just before the guest lost
// the grant must not reach page_ydocs. The guest's batch is re-authorised in the writing transaction.
async function storedYText(pageId: string): Promise<string> {
  const r = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [pageId]);
  if (r.rowCount === 0) return '';
  const d = new Y.Doc();
  Y.applyUpdate(d, new Uint8Array(r.rows[0].state as Buffer));
  const text = d.getXmlFragment('default').toString();
  d.destroy();
  return text;
}

test('a guest edit racing the guest\'s removal is refused in the writing transaction; nothing reaches page_ydocs', async () => {
  const p = await createPage(app, owner, 'Collab revoke race');
  await writeDoc(app, owner, p, paragraph('base'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-race');
  const m = await connect(p, (await ticketFor(owner, p)).ticket);
  // Every client gets an unawaited access recheck right after it joins, and sync can complete before it settles. A
  // removal staged while that recheck is still in flight is seen by it instead, and the socket is closed as revoked
  // before the refused write can report (staging gate 2026-11-28). Wait for the guest's recheck to settle first.
  let guestRecheckSettled: () => void = () => undefined;
  const guestRechecked = new Promise<void>((r) => {
    guestRecheckSettled = r;
  });
  setCollabWriterForTest({
    afterAccessRevalidation: (pageId, userId) => {
      if (pageId === p && userId === g.userId) guestRecheckSettled();
    },
  });
  const c = await connect(p, (await ticketFor(g, p)).ticket);
  await within(Promise.all([m.synced, c.synced, guestRechecked]), 5000, 'sync and the guest join recheck');
  let fired = 0;
  setCollabWriterForTest({
    beforeBatchPersist: async () => {
      if (fired++ > 0) return;
      // The removal commits after the room's last in-memory check and before the write.
      await superC.query(`DELETE FROM page_permissions WHERE page_id = $1 AND user_id = $2`, [p, g.userId]);
    },
  });
  try {
    typeParagraph(c, 'late guest edit');
    await waitFor(async () => c.control.some((x) => x.code === 'persist_failed'), 'the guest is told the write failed');
  } finally {
    setCollabWriterForTest(null);
  }
  assert.equal(fired, 1);
  assert.doesNotMatch(await storedYText(p), /late guest edit/);
  assert.doesNotMatch(m.doc.getXmlFragment('default').toString(), /late guest edit/, 'members never receive it');
  // A member's own edit in the same room is still written (member batches are unchanged).
  typeParagraph(m, 'member edit');
  await waitFor(async () => /member edit/.test(await storedYText(p)), 'member edit stored');
  // Guest batches that are still authorised are written as before.
  const p2 = await createPage(app, owner, 'Collab guest ok');
  await writeDoc(app, owner, p2, paragraph('base2'));
  const g2 = await inviteNewGuest(app, superC, owner, p2, 'editor', 'c-race-ok');
  const c2 = await connect(p2, (await ticketFor(g2, p2)).ticket);
  await within(c2.synced, 5000, 'sync 2');
  typeParagraph(c2, 'authorised guest edit');
  await waitFor(async () => /authorised guest edit/.test(await storedYText(p2)), 'guest edit stored');
  for (const s of [m, c, c2]) s.ws.close();
  await closeAllCollabRooms();
});

test('collab_guest_upsert_ydoc refuses missing arguments, a deleted page and a disabled guest', async () => {
  const p = await createPage(app, owner, 'Collab guest upsert sql');
  await writeDoc(app, owner, p, paragraph('x'));
  const g = await inviteNewGuest(app, superC, owner, p, 'editor', 'c-upsert-sql');
  const call = (page: string | null, ids: string[] | null) =>
    superC.query(`SELECT public.collab_guest_upsert_ydoc($1, '\\x00'::bytea, '\\x00'::bytea, 1, 1, $2::text[])`, [page, ids]);
  await assert.rejects(call(null, [g.userId]), /null argument/);
  await assert.rejects(call(p, null), /null argument/);
  await assert.rejects(call(p, []), /null argument/);
  await superC.query(`UPDATE users SET disabled_at = now() WHERE id = $1`, [g.userId]);
  await assert.rejects(call(p, [g.userId]), /guest_write_revoked/);
  await superC.query(`UPDATE users SET disabled_at = NULL WHERE id = $1`, [g.userId]);
  await superC.query(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [p]);
  await assert.rejects(call(p, [g.userId]), /page not found/);
});
