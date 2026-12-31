import { test as nodeTest, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../src/app.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { isUserBannedFromCollab, clearCollabTicketState, collabRefusalCountForTest, noteCollabRefusal, REFUSALS_BEFORE_COOLDOWN } from '../src/collab/tickets.ts';
import {
  closeAllCollabRooms,
  encodeIntegratedState,
  flushRoomState,
  getRoomForTest,
  joinCollabRoom,
  MAX_OUTBOUND_BUFFER_BYTES,
  MSG_SYNC,
  setCollabWriterForTest,
  type CollabSocket,
} from '../src/collab/rooms.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Security audit run-6 collab leads (fix batch T4): per-update cost, ban attribution, outbound buffering.
// Every check is a count of work done or bytes queued, never a timing.

const test = (name: string, fn: (t: TestContext) => unknown | Promise<unknown>) =>
  nodeTest(name, { timeout: 60_000 }, fn as never);

const OPEN = 1;
const tick = () => new Promise<void>((r) => setImmediate(r));

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface FakeSocket {
  socket: CollabSocket;
  sent: Array<string | Uint8Array>;
  handlers: Map<string, (...args: any[]) => void>;
  closes: Array<number | undefined>;
  terminated: () => boolean;
  /** Bytes the peer has not read: grows with every send until `drain` is called. */
  buffered: () => number;
  drain: () => void;
  preload: (n: number) => void;
}

function fakeSocket(): FakeSocket {
  const sent: Array<string | Uint8Array> = [];
  const handlers = new Map<string, (...args: any[]) => void>();
  const closes: Array<number | undefined> = [];
  let buffered = 0;
  let terminated = false;
  const socket: CollabSocket = {
    readyState: OPEN,
    send: (data) => {
      sent.push(data);
      buffered += typeof data === 'string' ? data.length : data.byteLength;
    },
    close: (code) => {
      closes.push(code);
      socket.readyState = 3;
      handlers.get('close')?.();
    },
    ping: () => {},
    terminate: () => {
      terminated = true;
      socket.readyState = 3;
      handlers.get('close')?.();
    },
    on: (event, listener) => {
      handlers.set(event, listener);
    },
    off: (event) => {
      handlers.delete(event);
    },
    get bufferedAmount() {
      return buffered;
    },
  };
  return { socket, sent, handlers, closes, terminated: () => terminated, buffered: () => buffered, drain: () => { buffered = 0; }, preload: (n) => { buffered += n; } };
}

function updateFrame(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  syncProtocol.writeUpdate(enc, update);
  return encoding.toUint8Array(enc);
}

/** The answer to a sync request, the only message in which a browser sends other people's words. */
function step2Frame(update: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  encoding.writeVarUint(enc, syncProtocol.messageYjsSyncStep2);
  encoding.writeVarUint8Array(enc, update);
  return encoding.toUint8Array(enc);
}

/** What a browser answers that has nothing the server lacks. */
const NOTHING_MISSING = step2Frame(Y.encodeStateAsUpdate(new Y.Doc()));

function step1Frame(sv: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  encoding.writeVarUint(enc, syncProtocol.messageYjsSyncStep1);
  encoding.writeVarUint8Array(enc, sv);
  return encoding.toUint8Array(enc);
}

function para(text: string): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  return p;
}

/** A client-side Y.Doc whose local edits are captured as update frames. */
function clientDoc(): { doc: Y.Doc; updates: Uint8Array[] } {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  return { doc, updates };
}

const SUPER_URL = process.env.DATABASE_URL;
function superClient(): pg.Client {
  // The whole URL, credentials included: the staging box connects over TCP with a password.
  if (SUPER_URL) return new pg.Client({ connectionString: SUPER_URL });
  return new pg.Client({ host: '/tmp', user: 'postgres', database: 'notion_test' });
}

/** The app's tenant role, exactly as the app connects (APP_DATABASE_URL), or the local default socket. */
function tenantClient(): pg.Client {
  const url = process.env.APP_DATABASE_URL;
  if (url) return new pg.Client({ connectionString: url });
  return new pg.Client({ host: '/tmp', user: 'notion_test_user', database: 'notion_test' });
}

type App = ReturnType<typeof buildApp>;

async function register(app: App, label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `t4-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: `T4 ${label}` } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  return { email, token: body.accessToken, userId: body.user.id };
}

async function setup(app: App) {
  const owner = await register(app, 'owner');
  const h = { authorization: `Bearer ${owner.token}` };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: h })).body) as Array<{ id: string }>;
  const workspaceId = ws[0].id;
  const second = await register(app, 'second');
  const inv = await app.inject({ method: 'POST', url: `/workspaces/${workspaceId}/invites`, headers: h, payload: { email: second.email, role: 'editor' } });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${second.token}` },
    payload: { token: await mailedInviteToken(inv) },
  });
  assert.equal(acc.statusCode, 200, acc.body);
  const page = JSON.parse((await app.inject({ method: 'POST', url: '/pages', headers: h, payload: { workspaceId, title: 'T4' } })).body) as { id: string };
  const join = async (user: { userId: string }, canWrite = true) => {
    const { credentialEpoch } = await checkCollabAccess(user.userId, page.id);
    const s = fakeSocket();
    await joinCollabRoom({ pageId: page.id, workspaceId, userId: user.userId, userName: 'T4', canWrite, credentialEpoch, socket: s.socket });
    return s;
  };
  const send = (s: FakeSocket, frame: Uint8Array) => s.handlers.get('message')!(Buffer.from(frame), true);
  return { owner, second, workspaceId, page, join, send };
}

test('lead 1: updates arriving while a batch is persisting coalesce into one batch (one validate+persist), not one batch per frame', async () => {
  const app = buildApp();
  clearCollabTicketState();
  const persists: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const firstEntered = new Promise<void>((r) => (entered = r));
  let gateOpen = false;
  setCollabWriterForTest({
    persistYdoc: async (_p, state) => {
      persists.push(state.byteLength);
    },
    beforeBatchPersist: async () => {
      entered();
      if (!gateOpen) await gate;
    },
  });
  try {
    const { owner, second, join, send } = await setup(app);
    const writer = await join(owner);
    const observer = await join(second, false);
    const obsDoc = new Y.Doc();
    const seen = (): number => obsDoc.getXmlFragment('default').length;
    observer.handlers.set('message', observer.handlers.get('message')!);
    // Observer applies every update frame the server broadcasts.
    const origSend = observer.socket.send;
    observer.socket.send = (data) => {
      origSend(data);
      if (typeof data !== 'string') {
        const dec = decoding.createDecoder(data);
        if (decoding.readVarUint(dec) === MSG_SYNC) {
          const t = decoding.readVarUint(dec);
          if (t === syncProtocol.messageYjsUpdate || t === syncProtocol.messageYjsSyncStep2) {
            Y.applyUpdate(obsDoc, decoding.readVarUint8Array(dec));
          }
        }
      }
    };
    const c = clientDoc();
    const frag = c.doc.getXmlFragment('default');
    const N = 12;
    for (let i = 0; i < N; i++) frag.insert(i, [para(`k${i}`)]);
    assert.equal(c.updates.length, N);

    send(writer, updateFrame(c.updates[0]));
    await firstEntered; // batch 1 is now held inside its persist step
    for (let i = 1; i < N; i++) {
      send(writer, updateFrame(c.updates[i]));
      await tick(); // each frame arrives in its own socket read, as real keystrokes do
    }
    gateOpen = true;
    release();
    await until(() => seen() === N, 'all updates broadcast');
    assert.ok(persists.length <= 2, `expected the ${N - 1} queued frames to share one batch, got ${persists.length} persists`);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

// re-review 2026-12-21 #2: the owner of parked content that integrates during a batch is replayed too, so the
// editor who parked the forbidden struct is named (before: ambiguous, nobody banned); the editor who only supplied the
// dependency never is. Over the attribution budget the rejection stays ambiguous: the second case below.
test('lead 2: an honest editor completing another editor\'s parked invalid structs is not banned or audited as the offender; the parker is', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const attacker = await join(owner); // A
    const honest = await join(second); // B
    const b = clientDoc();
    b.doc.getXmlFragment('default').insert(0, [para('honest')]);
    const a = clientDoc();
    Y.applyUpdate(a.doc, b.updates[0]);
    a.doc.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]); // origin = B's item
    send(attacker, updateFrame(a.updates[a.updates.length - 1])); // dangling: parks
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'A parked');
    send(honest, updateFrame(b.updates[0])); // supplies the missing item: A's parked script integrates
    await until(() => attacker.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the editor who parked the script is banned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest editor must not be banned');
    await until(async () => (await auditActors(sup, page.id)).length > 0, 'rejection row');
    assert.deepEqual(await auditActors(sup, page.id), [owner.userId], 'one audit row, naming the parker');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2: over the attribution budget, a parked struct completed by another editor is ambiguous: nobody banned, a system row', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {}, attributionBudget: { maxBytes: 1 } });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, workspaceId, join, send } = await setup(app);
    const attacker = await join(owner); // A
    const honest = await join(second); // B

    const b = clientDoc();
    b.doc.getXmlFragment('default').insert(0, [para('honest')]);
    const uB = b.updates[0];
    const a = clientDoc();
    Y.applyUpdate(a.doc, uB);
    a.doc.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]); // origin = B's item
    const uA = a.updates[a.updates.length - 1]; // updates[0] is B's own update, applied above

    send(attacker, updateFrame(uA)); // dangling: parks, integrated state is still valid
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'A parked');
    assert.equal(attacker.closes.length, 0, 'A\'s parked update does not poison the room yet');
    assert.equal(attacker.terminated(), false);

    send(honest, updateFrame(uB)); // supplies the missing item: A's parked script integrates and fails validation
    await until(() => attacker.closes.length > 0 || attacker.terminated(), 'room poisoned');
    await new Promise((r) => setTimeout(r, 200)); // let the audit insert land

    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest editor must not be banned');
    const rows = await sup.query(`SELECT actor_user_id FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page.id]);
    for (const r of rows.rows) assert.notEqual(r.actor_user_id, second.userId, 'the audit row must not name the honest editor');
    // Attribution is ambiguous, so the rejection is still recorded, without an actor.
    await until(async () => (await sup.query(`SELECT 1 FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected' AND actor_user_id IS NULL AND meta->>'ambiguousSender' = 'true'`, [page.id])).rows.length === 1, 'actor-less rejection row');
    const row = (await sup.query(`SELECT id, actor_kind, workspace_id FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected' AND meta->>'ambiguousSender' = 'true'`, [page.id])).rows[0];
    assert.equal(row.actor_kind, 'system');
    assert.equal(row.workspace_id, null);
    // Tenant audit RLS: the workspace owner (an admin who reads the workspace's audit log) does not see it.
    const tenant = tenantClient();
    await tenant.connect();
    try {
      await tenant.query('BEGIN');
      await tenant.query(`SELECT set_config('app.user_id', $1, true)`, [owner.userId]);
      const visible = await tenant.query(`SELECT 1 FROM audit_log WHERE id = $1`, [row.id]);
      assert.equal(visible.rows.length, 0, 'the system row is hidden from tenant audit reads');
      const own = await tenant.query(`SELECT 1 FROM audit_log WHERE workspace_id = $1 LIMIT 1`, [workspaceId]);
      assert.ok(own.rows.length > 0, 'control: the same session does read its own workspace audit rows');
      await tenant.query('ROLLBACK');
    } finally {
      await tenant.end();
    }
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, 'nobody is banned when the sender is ambiguous');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2: in one batch the sender of the invalid update is banned and audited, not the last sender', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    const gd = clientDoc();
    gd.doc.getXmlFragment('default').insert(0, [para('fine')]);
    send(bad, updateFrame(bd.updates[0]));
    send(good, updateFrame(gd.updates[0])); // same tick: one batch, the honest one last
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the sender of the invalid update is banned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false);
    await until(async () => (await sup.query(`SELECT 1 FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected' AND actor_user_id = $2`, [page.id, owner.userId])).rows.length > 0, 'audit row names the offender');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 3: a read-only socket that never reads cannot make the server queue more than a bounded number of full-state replies', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, join, send } = await setup(app);
    const writer = await join(owner);
    const reader = await join(second, false);
    const c = clientDoc();
    const frag = c.doc.getXmlFragment('default');
    const filler = 'x'.repeat(8_000);
    for (let i = 0; i < 125; i++) frag.insert(i, [para(filler)]); // ~1 MB of state
    send(writer, updateFrame(Y.encodeStateAsUpdate(c.doc)));
    await until(() => writer.sent.length > 0 && c.doc.getXmlFragment('default').length === 125 && reader.sent.length >= 2, 'doc stored', 10_000);
    // Give the batch time to finish, then measure one full-state reply.
    await until(async () => {
      const before = reader.buffered();
      send(reader, step1Frame(Y.encodeStateVector(new Y.Doc())));
      await tick();
      return reader.buffered() - before > 900_000;
    }, 'full-state reply measured');
    reader.drain();
    const stateBytes = (() => {
      const before = reader.buffered();
      send(reader, step1Frame(Y.encodeStateVector(new Y.Doc())));
      return reader.buffered() - before;
    })();
    reader.drain();
    assert.ok(stateBytes > 900_000, `full state is about 1 MB, got ${stateBytes}`);

    // The peer now stops reading: 25 empty-state-vector step-1 frames, as fast as the rate limit allows.
    for (let i = 0; i < 25; i++) {
      send(reader, step1Frame(Y.encodeStateVector(new Y.Doc())));
      if (i % 10 === 9) await new Promise((r) => setTimeout(r, 1_050));
    }
    assert.ok(reader.buffered() <= MAX_OUTBOUND_BUFFER_BYTES, `unread bytes must never pass the cap, got ${reader.buffered()}`);
    assert.equal(reader.terminated(), true, 'a peer that never drains is disconnected');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2 (round 2): a sender who splits one forbidden change into dependent updates is still named and banned, the honest sender in the batch is not', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const bd = clientDoc();
    const p1 = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(0, [p1]); // valid alone
    p1.insert(0, [new Y.XmlElement('script')]); // dangling alone (parent unknown), forbidden once combined
    assert.equal(bd.updates.length, 2);
    const gd = clientDoc();
    gd.doc.getXmlFragment('default').insert(0, [para('fine')]);
    send(bad, updateFrame(bd.updates[0]));
    send(good, updateFrame(gd.updates[0]));
    send(bad, updateFrame(bd.updates[1]));
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the splitting sender is banned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest sender is not');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2 (round 2): a cross-sender interaction inside one batch rejects the batch and sends nothing; the sender of the parked struct is banned, the other is not (re-review #2)', async () => {
  const app = buildApp();
  clearCollabTicketState();
  const persisted: number[] = [];
  setCollabWriterForTest({ persistYdoc: async (_p, state) => { persisted.push(state.byteLength); } });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [para('honest')]);
    const ad = clientDoc();
    Y.applyUpdate(ad.doc, bd.updates[0]);
    ad.doc.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]);
    send(a, updateFrame(ad.updates[ad.updates.length - 1]));
    send(b, updateFrame(bd.updates[0]));
    await until(() => a.closes.length > 0 && b.closes.length > 0, 'both senders disconnected');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the script was A\'s');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'B only supplied the dependency');
    assert.equal(persisted.length, 0, 'the invalid state was never persisted');
    assert.equal(a.sent.filter((m) => typeof m !== 'string').length, b.sent.filter((m) => typeof m !== 'string').length, 'no update frame was broadcast');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2 (round 2): attribution work is budgeted by senders and by bytes; over budget is ambiguous (nobody banned)', async () => {
  for (const budget of [{ maxBytes: 1 }]) {
    const app = buildApp();
    clearCollabTicketState();
    setCollabWriterForTest({ persistYdoc: async () => {}, attributionBudget: budget });
    try {
      const { owner, second, page, join, send } = await setup(app);
      const a = await join(owner);
      const b = await join(second);
      for (const [sock] of [[a], [b]] as const) {
        const d = clientDoc();
        d.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]); // each is invalid on its own
        send(sock, updateFrame(d.updates[0]));
      }
      await until(() => a.closes.length > 0 && b.closes.length > 0, 'room poisoned');
      assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, JSON.stringify(budget));
      assert.equal(isUserBannedFromCollab(page.id, second.userId), false, JSON.stringify(budget));
    } finally {
      setCollabWriterForTest(null);
      await closeAllCollabRooms();
      await app.close();
    }
  }
});

test('lead 2 (round 2): two senders who are each invalid on their own are both banned', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    for (const sock of [a, b]) {
      const d = clientDoc();
      d.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
      send(sock, updateFrame(d.updates[0]));
    }
    await until(() => a.closes.length > 0 && b.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true);
    assert.equal(isUserBannedFromCollab(page.id, second.userId), true);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 3 (round 2): a frame that would push the unread queue past the cap is not sent and the socket is dropped', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { second, join, send } = await setup(app);
    const reader = await join(second, false);
    const sentBefore = reader.sent.length;
    reader.preload(MAX_OUTBOUND_BUFFER_BYTES - reader.buffered() - 1); // any reply is larger than the 1 byte of room left
    send(reader, step1Frame(Y.encodeStateVector(new Y.Doc())));
    assert.equal(reader.terminated(), true);
    assert.equal(reader.sent.length, sentBefore, 'nothing further was queued');
    assert.ok(reader.buffered() <= MAX_OUTBOUND_BUFFER_BYTES);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2: a room whose state fails validation at flush (no batch to attribute) bans and audits its last editor only', async () => {
  // persistRoomState / materializeRoomState re-validate the whole room before writing. Content only reaches the room
  // through validated batches, so the state is corrupted here through the test seam; the room then has no batch to
  // attribute and blames the user whose batch it applied last.
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const watcher = await join(owner);
    const editor = await join(second);
    const d = clientDoc();
    d.doc.getXmlFragment('default').insert(0, [para('fine')]);
    send(editor, updateFrame(d.updates[0]));
    await until(() => watcher.sent.some((m) => typeof m !== 'string'), 'the valid update is applied and broadcast');
    const room = getRoomForTest(page.id);
    assert.ok(room, 'the room is live');
    room.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    room.dirtyMaterialize = true;
    await flushRoomState(page.id);
    assert.equal(isUserBannedFromCollab(page.id, second.userId), true, 'the last editor is banned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, 'a connected user who did not edit is not');
    for (const s of [watcher, editor]) {
      assert.deepEqual(s.closes, [4008], 'every connection is closed as an invalid document');
      assert.ok(s.sent.some((m) => typeof m === 'string' && JSON.parse(m).type === 'reload'), 'and told to reload');
    }
    await until(
      async () => (await sup.query(`SELECT 1 FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page.id])).rows.length > 0,
      'rejection row',
    );
    const rows = await sup.query(`SELECT actor_user_id FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [page.id]);
    assert.deepEqual(rows.rows.map((r) => r.actor_user_id), [second.userId], 'one audit row, naming the last editor');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('a room whose state fails validation when only the Y state is left to save is rejected, not saved', async () => {
  // persistRoomState validates again behind materializeRoomState. The doc block is up to date here (nothing to
  // materialise), so this second check is the only one between the corrupted state and the stored Y state.
  const app = buildApp();
  clearCollabTicketState();
  let persisted = 0;
  setCollabWriterForTest({ persistYdoc: async () => { persisted += 1; } });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const watcher = await join(owner);
    const editor = await join(second);
    const d = clientDoc();
    d.doc.getXmlFragment('default').insert(0, [para('fine')]);
    send(editor, updateFrame(d.updates[0]));
    await until(() => watcher.sent.some((m) => typeof m !== 'string'), 'the valid update is applied and broadcast');
    const room = getRoomForTest(page.id) as (ReturnType<typeof getRoomForTest> & { dirtyPersist: boolean }) | null;
    assert.ok(room, 'the room is live');
    await flushRoomState(page.id);
    room.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    room.dirtyMaterialize = false;
    room.dirtyPersist = true;
    const before = persisted;
    await closeAllCollabRooms();
    assert.equal(persisted, before, 'the corrupted state is never written');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), true, 'the last editor is banned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, 'a connected user who did not edit is not');
    for (const s of [watcher, editor]) assert.deepEqual(s.closes, [1001], 'the shutdown itself closed the connections first');
    assert.ok(getRoomForTest(page.id) === null, 'the room is gone');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('lead 2 (pen test 2026-12-21): a sender who parks forbidden content in one batch and supplies its dependency in a later one is banned', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const bd = clientDoc();
    const p1 = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(0, [p1]); // valid alone
    p1.insert(0, [new Y.XmlElement('script')]); // dangling alone (parent unknown), forbidden once combined
    p1.insert(1, [para('also parked')]); // a second dangling update from the same sender
    const p2 = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(1, [p2]);
    bd.doc.getXmlFragment('default').delete(1, 1); // a delete of an item the server never saw: parks as a delete set
    assert.equal(bd.updates.length, 5);
    send(bad, updateFrame(bd.updates[1])); // batch 1: three parked updates
    send(bad, updateFrame(bd.updates[2]));
    send(bad, updateFrame(bd.updates[4]));
    await until(() => (getRoomForTest(page.id)?.doc.store.pendingDs ?? null) !== null, 'structs and delete parked');
    assert.ok(getRoomForTest(page.id)?.doc.store.pendingStructs);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(bad.closes.length, 0, 'parking alone does not poison the room');
    const gd = clientDoc();
    gd.doc.getXmlFragment('default').insert(0, [para('fine')]);
    send(good, updateFrame(gd.updates[0]));
    send(bad, updateFrame(bd.updates[0])); // batch 2: supplies the parent, the parked script integrates
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the sender who parked the forbidden struct is banned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest sender in the batch is not');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

// review of the pen-test fix (2026-12-21). (a) Parked-update ownership was inferred from the room's net pending
// bytes, so one update that resolved an old large park while parking a new smaller forbidden struct went unrecorded.
// (b) Whole client updates were kept, so padding them with integrated state grew the record without bound and spent
// the attribution budget. (c) What a sender may keep parked is capped; over the cap the sender is named.

/** Polls until the room has applied everything sent so far (its pending content matches `parked`). */
async function settled(pageId: string, parked: boolean): Promise<void> {
  await until(() => (getRoomForTest(pageId)?.doc.store.pendingStructs != null) === parked, `room pending = ${parked}`);
  await new Promise((r) => setTimeout(r, 50));
}

test('Sol 2026-12-21 (a): one update that resolves an older, larger park and parks a smaller forbidden struct is still owned by its sender', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const bd = clientDoc();
    const frag = bd.doc.getXmlFragment('default');
    const p0 = new Y.XmlElement('paragraph');
    frag.insert(0, [p0]); // [0] D1
    p0.insert(0, [new Y.XmlText('benign '.repeat(400))]); // [1] B: large, dangling on D1
    const p2 = new Y.XmlElement('paragraph');
    frag.insert(1, [p2]); // [2] D2
    p2.insert(0, [new Y.XmlElement('script')]); // [3] S: small, dangling on D2, forbidden once integrated
    assert.equal(bd.updates.length, 4);
    send(bad, updateFrame(bd.updates[1])); // batch 1: B parks
    await settled(page.id, true);
    send(bad, updateFrame(Y.mergeUpdates([bd.updates[0], bd.updates[3]]))); // batch 2: B integrates, S parks (net smaller)
    await settled(page.id, true);
    assert.equal(bad.closes.length, 0);
    const gd = clientDoc();
    gd.doc.getXmlFragment('default').insert(0, [para('fine')]);
    send(good, updateFrame(gd.updates[0]));
    send(bad, updateFrame(bd.updates[2])); // batch 3: D2 arrives, S integrates
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the sender who parked the script is banned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest sender is not');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol 2026-12-21 (b): padding parked updates with integrated state does not grow the record or make attribution ambiguous', async () => {
  const app = buildApp();
  clearCollabTicketState();
  // A budget that fits the integrated state and the real parked content a few times over, but not the padded updates.
  setCollabWriterForTest({ persistYdoc: async () => {}, attributionBudget: { maxBytes: 120_000 } });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const gd = clientDoc();
    gd.doc.getXmlFragment('default').insert(0, [para('x'.repeat(20_000))]); // ~20 KB of integrated content
    send(good, updateFrame(gd.updates[0]));
    await until(() => (getRoomForTest(page.id)?.doc.getXmlFragment('default').length ?? 0) === 1, 'content stored');
    const padding = Y.encodeStateAsUpdate(getRoomForTest(page.id)!.doc);
    assert.ok(padding.byteLength > 20_000);

    const bd = clientDoc();
    Y.applyUpdate(bd.doc, padding);
    bd.updates.length = 0;
    const frag = bd.doc.getXmlFragment('default');
    const p1 = new Y.XmlElement('paragraph');
    frag.insert(1, [p1]); // [0] the dependency, sent last
    p1.insert(0, [new Y.XmlElement('script')]); // [1] forbidden, dangling
    for (let i = 0; i < 6; i++) p1.insert(1, [new Y.XmlText(`t${i}`)]); // [2..7] tiny, dangling
    for (let i = 1; i < 8; i++) send(bad, updateFrame(Y.mergeUpdates([padding, bd.updates[i]])));
    await settled(page.id, true);
    const room = getRoomForTest(page.id)!;
    const kept = [...room.parkedUpdates.values()].reduce((n, u) => n + u.byteLength, 0);
    assert.ok(kept < 2_000, `only the parked structs are kept, not the padding (kept ${kept} bytes)`);
    send(bad, updateFrame(bd.updates[0]));
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the padding sender is named, not ambiguous');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol 2026-12-21 (c): a sender who alone parks more than the room keeps is disconnected, and it counts against them; a sender who parks a little goes on in the same room', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {}, parkedMaxBytesPerRoom: 3_000 });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    // The honest sender parks a little (a keystroke whose paragraph it never sent): under the cap.
    const gd = clientDoc();
    const gp = new Y.XmlElement('paragraph');
    gd.doc.getXmlFragment('default').insert(0, [gp]);
    gp.insert(0, [new Y.XmlText('typed offline')]);
    send(good, updateFrame(gd.updates[1]));
    await settled(page.id, true);
    // The flooding sender parks distinct, valid content past the cap, one update at a time.
    const bd = clientDoc();
    const bp = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(0, [bp]);
    for (let i = 0; i < 4; i++) bp.insert(i, [new Y.XmlText(`${i}`.repeat(1_000))]);
    const room = getRoomForTest(page.id) as never as { opQueue: Promise<void> };
    send(bad, NOTHING_MISSING); // the question on joining
    for (let i = 1; i <= 4; i++) {
      send(bad, updateFrame(bd.updates[i]));
      await room.opQueue;
      if (i === 1) send(bad, NOTHING_MISSING); // asked once more, because something of theirs waits
    }
    assert.deepEqual(bad.closes, [1013]);
    assert.deepEqual([owner, second].map((a) => collabRefusalCountForTest(page.id, a.userId)), [1, 0]);
    assert.deepEqual([owner, second].map((a) => isUserBannedFromCollab(page.id, a.userId)), [false, false]);
    assert.deepEqual([getRoomForTest(page.id) === (room as never), good.closes], [true, []], 'the page does not start over');
    assert.deepEqual(await auditActors(sup, page.id), []);
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol 2026-12-21: a sender whose parked content has integrated drops out of the record; another sender still parked stays', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const bd = clientDoc();
    const bp = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(0, [bp]);
    bp.insert(0, [new Y.XmlText('b waits')]);
    send(b, updateFrame(bd.updates[1])); // b parks and never sends the paragraph
    await settled(page.id, true);
    const plain = clientDoc();
    plain.doc.getXmlFragment('default').insert(0, [para('nothing parked')]);
    send(a, updateFrame(plain.updates[0])); // a sender with nothing parked, while b is: no record for a
    await until(() => (getRoomForTest(page.id)?.doc.getXmlFragment('default').length ?? 0) === 1, 'plain applied');
    assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()], [second.userId]);
    const ad = clientDoc();
    const ap = new Y.XmlElement('paragraph');
    ad.doc.getXmlFragment('default').insert(0, [ap]);
    ap.insert(0, [new Y.XmlText('a waits')]);
    send(a, updateFrame(ad.updates[1]));
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    send(a, updateFrame(ad.updates[0])); // a's dependency: its parked text integrates
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === false, 'a dropped out');
    assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()], [second.userId]);
    assert.equal(a.closes.length + b.closes.length, 0);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

// Pen test 2026-12-21 F3: limits add up across senders, so a rejection caused only by a size limit names only a sender
// whose own content alone breaks the limit (more new characters in one text than a run may hold, more new nodes than a
// document may hold, or a chain of new nested elements deeper than the nesting limit, as ownGrowthBreaksLimit measures
// it against the room's integrated state). Nobody else is banned or audited: the batch is refused, its senders are told
// to reload, and the room keeps its state. Forbidden content still bans its sender even when a limit also broke.

async function auditActors(sup: pg.Client, pageId: string): Promise<string[]> {
  const r = await sup.query(`SELECT actor_user_id FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`, [pageId]);
  return r.rows.map((x) => x.actor_user_id as string);
}

function deepest(doc: Y.Doc): Y.XmlElement {
  let el = doc.getXmlFragment('default').get(0) as Y.XmlElement;
  while (el.length > 0 && el.get(0) instanceof Y.XmlElement) el = el.get(0) as Y.XmlElement;
  return el;
}

/** `depth` nested blockquotes, in ONE transaction (one update). */
function nest(doc: Y.Doc, depth: number): void {
  doc.transact(() => {
    let parent: Y.XmlFragment | Y.XmlElement = doc.getXmlFragment('default');
    for (let i = 0; i < depth; i++) {
      const b = new Y.XmlElement('blockquote');
      parent.insert(0, [b]);
      parent = b;
    }
  });
}

test('F3: an honest editor who adds one character to a run another filled to the limit is refused, not banned or audited', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const ad = clientDoc();
    ad.doc.getXmlFragment('default').insert(0, [para('x'.repeat(200_000))]);
    send(a, updateFrame(ad.updates[0]));
    await until(() => (getRoomForTest(page.id)?.doc.getXmlFragment('default').length ?? 0) === 1, 'the full run is stored');
    const bd = clientDoc();
    Y.applyUpdate(bd.doc, ad.updates[0]);
    ((bd.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(200_000, 'y');
    send(b, updateFrame(bd.updates[bd.updates.length - 1]));
    await until(() => b.closes.length > 0, 'the crossing update is refused');
    assert.deepEqual(b.closes, [4008]);
    assert.ok(b.sent.some((m) => typeof m === 'string' && JSON.parse(m).type === 'reload'), 'told to reload');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest editor is not banned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
    assert.deepEqual(a.closes, [], 'the room is not reset for everyone');
    const room = getRoomForTest(page.id);
    assert.ok(room, 'the room is still live');
    assert.equal(((room.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).length, 200_000, 'its state is unchanged');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(await auditActors(sup, page.id), [], 'nobody is audited');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: a sender whose own update alone is over the text limit is banned and audited', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const watcher = await join(second);
    const bad = await join(owner);
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [para('x'.repeat(200_001))]);
    send(bad, updateFrame(bd.updates[0]));
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true);
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false);
    assert.deepEqual(watcher.closes, [4008]);
    await until(async () => (await auditActors(sup, page.id)).length > 0, 'rejection row');
    assert.deepEqual(await auditActors(sup, page.id), [owner.userId]);
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: forbidden content wins over a limit: crossing the text limit with a script beside it bans the sender', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const ad = clientDoc();
    ad.doc.getXmlFragment('default').insert(0, [para('x'.repeat(200_000))]);
    send(a, updateFrame(ad.updates[0]));
    await until(() => (getRoomForTest(page.id)?.doc.getXmlFragment('default').length ?? 0) === 1, 'the full run is stored');
    const bd = clientDoc();
    Y.applyUpdate(bd.doc, ad.updates[0]);
    bd.doc.transact(() => {
      ((bd.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(200_000, 'y');
      bd.doc.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]);
    });
    send(b, updateFrame(bd.updates[bd.updates.length - 1]));
    await until(() => b.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), true, 'the script sender is banned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: depth: one level past a chain another built to the limit is refused unbanned; a script hidden below it is banned', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const ad = clientDoc();
    nest(ad.doc, 35); // the deepest empty chain the validator accepts
    send(a, updateFrame(ad.updates[0]));
    await until(() => (getRoomForTest(page.id)?.doc.getXmlFragment('default').length ?? 0) === 1, 'the chain is stored');
    assert.equal(a.closes.length, 0);
    const bd = clientDoc();
    Y.applyUpdate(bd.doc, ad.updates[0]);
    deepest(bd.doc).insert(0, [para('one more level')]);
    send(b, updateFrame(bd.updates[bd.updates.length - 1]));
    await until(() => b.closes.length > 0, 'refused');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'one level past the limit is not a ban');
    assert.deepEqual(a.closes, []);
    // The owner now hides a script below the nesting limit (two new levels: alone, not past it): it is still found.
    const ad2 = clientDoc();
    Y.applyUpdate(ad2.doc, ad.updates[0]);
    const q = new Y.XmlElement('blockquote');
    q.insert(0, [new Y.XmlElement('script')]);
    deepest(ad2.doc).insert(0, [q]);
    send(a, updateFrame(ad2.updates[ad2.updates.length - 1]));
    await until(() => a.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: a sender whose own chain of nested elements is past the nesting limit is banned', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, page, join, send } = await setup(app);
    const bad = await join(owner);
    const bd = clientDoc();
    nest(bd.doc, 40);
    send(bad, updateFrame(bd.updates[0]));
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: a growth-only flood in one batch (several updates, each under the limit, over it together) bans its sender; the honest sender in the batch is not', async () => {
  const app = buildApp();
  clearCollabTicketState();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  let entered!: () => void;
  const firstEntered = new Promise<void>((r) => (entered = r));
  setCollabWriterForTest({
    persistYdoc: async () => {},
    beforeBatchPersist: async () => {
      if (held) return;
      held = true;
      entered();
      await gate;
    },
  });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const first = clientDoc();
    first.doc.getXmlFragment('default').insert(0, [para('first')]);
    send(good, updateFrame(first.updates[0])); // batch 1, held at the persist step
    await firstEntered;
    const bd = clientDoc();
    const t = new Y.XmlText();
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [t]);
    bd.doc.getXmlFragment('default').insert(0, [p]);
    for (let i = 0; i < 3; i++) t.insert(t.length, 'z'.repeat(70_000)); // 210,000 in one run, 70,000 per update
    const gd = clientDoc();
    Y.applyUpdate(gd.doc, first.updates[0]);
    gd.doc.getXmlFragment('default').insert(1, [para('honest')]);
    for (const u of bd.updates) send(bad, updateFrame(u)); // batch 2: the flood ...
    send(good, updateFrame(gd.updates[gd.updates.length - 1])); // ... and an honest edit
    release();
    await until(() => bad.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the flooding sender is banned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false, 'the honest sender is not');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: in a batch with forbidden content, an honest sender who only crossed a limit is not banned; the forbidden sender is', async () => {
  const app = buildApp();
  clearCollabTicketState();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  let entered!: () => void;
  const firstEntered = new Promise<void>((r) => (entered = r));
  setCollabWriterForTest({
    persistYdoc: async () => {},
    beforeBatchPersist: async () => {
      if (held) return;
      held = true;
      entered();
      await gate;
    },
  });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const bad = await join(owner);
    const good = await join(second);
    const ad = clientDoc();
    ad.doc.getXmlFragment('default').insert(0, [para('x'.repeat(200_000))]);
    send(bad, updateFrame(ad.updates[0])); // batch 1 (valid, at the limit), held at the persist step
    await firstEntered;
    const gd = clientDoc();
    Y.applyUpdate(gd.doc, ad.updates[0]);
    ((gd.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(200_000, 'y');
    const bd = clientDoc();
    Y.applyUpdate(bd.doc, ad.updates[0]);
    bd.doc.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]);
    send(good, updateFrame(gd.updates[gd.updates.length - 1])); // batch 2: the honest one-character crossing ...
    send(bad, updateFrame(bd.updates[bd.updates.length - 1])); // ... and a script
    release();
    await until(() => bad.closes.length > 0 && good.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true);
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('F3: a limit failure over the attribution budget bans nobody and keeps the room', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {}, attributionBudget: { maxBytes: 1 } });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const watcher = await join(second);
    const bad = await join(owner);
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [para('x'.repeat(200_001))]);
    send(bad, updateFrame(bd.updates[0]));
    await until(() => bad.closes.length > 0, 'refused');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false);
    assert.deepEqual(watcher.closes, [], 'the room stays up');
    assert.ok(getRoomForTest(page.id));
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

// re-review 2026-12-21 #1: parked-content records are capped per ROOM (bytes and entries), not only per sender.
// Many accounts parking the same delete set (Yjs keeps it once, the records once per account) no longer grow the
// records past the cap: a disconnected owner's record is evicted first (oldest first); if that is not enough, the batch
// whose sender would cross the cap is refused (reload, no ban: re-sending content others already parked is not proof of
// anything) and the refusal counts against that sender (#4). Records of owners whose content integrates are dropped
// whoever's batch integrated it.

async function addEditor(app: App, owner: { token: string }, workspaceId: string, label: string) {
  const user = await register(app, label);
  const h = { authorization: `Bearer ${owner.token}` };
  const inv = await app.inject({ method: 'POST', url: `/workspaces/${workspaceId}/invites`, headers: h, payload: { email: user.email, role: 'editor' } });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: { authorization: `Bearer ${user.token}` },
    payload: { token: await mailedInviteToken(inv) },
  });
  assert.equal(acc.statusCode, 200, acc.body);
  return user;
}

/** A delete of an item the server never saw: it parks as a delete set and nothing else. */
function danglingDelete(): Uint8Array {
  const d = clientDoc();
  d.doc.getXmlFragment('default').insert(0, [para('never sent')]);
  d.doc.getXmlFragment('default').delete(0, 1);
  return d.updates[1];
}

/** As the cap counts them: as they were sent. */
function recordBytes(pageId: string): number {
  return [...getRoomForTest(pageId)!.parkedUpdates.values()].reduce((n, u) => n + Y.convertUpdateFormatV2ToV1(u).byteLength, 0);
}

test('Sol2 #1: accounts re-parking the same delete set cannot grow the records past the room cap: all of it goes, and one of them pays', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, workspaceId, join, send } = await setup(app);
    const third = await addEditor(app, owner, workspaceId, 'third');
    const a = await join(owner);
    const b = await join(second);
    const c = await join(third);
    const del = danglingDelete();
    send(a, updateFrame(del));
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    for (let i = 0; i < 2; i++) send(a, NOTHING_MISSING); // asked on joining, and because something of theirs waits
    const one = recordBytes(page.id);
    setCollabWriterForTest({ persistYdoc: async () => {}, parkedMaxBytesPerRoom: 2 * one });
    send(b, updateFrame(del)); // the same delete set again: Yjs keeps it once, the records twice
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(second.userId) === true, 'b parked');
    assert.equal(recordBytes(page.id), 2 * one);
    send(c, updateFrame(del)); // a third copy crosses the room cap
    await until(() => a.closes.length > 0, 'a disconnected');
    assert.deepEqual([a, b, c].map((p) => p.closes), [[1013], [], []], 'all have as much there: who has had it there longest pays, and the room is not reset');
    assert.equal(recordBytes(page.id), 0, 'the records are gone');
    assert.ok(getRoomForTest(page.id)!.doc.store.pendingDs === null, 'and what they stood for');
    assert.deepEqual([owner, second, third].map((p) => collabRefusalCountForTest(page.id, p.userId)), [1, 0, 0]);
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, 'not banned');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await auditActors(sup, page.id), [], 'nobody is audited');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #1: a disconnected owner\'s record is dropped when another editor\'s batch integrates its content', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const bd = clientDoc();
    const bp = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(0, [bp]);
    bp.insert(0, [new Y.XmlText('b waits')]);
    send(b, updateFrame(bd.updates[1]));
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(second.userId) === true, 'b parked');
    b.socket.close(1000);
    send(a, step2Frame(bd.updates[0])); // a relays the paragraph: b's parked text integrates
    await until(() => (getRoomForTest(page.id)?.doc.store.pendingStructs ?? null) === null, 'integrated');
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()], [], 'b\'s record is gone');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #1: a sender whose parked content stays pending while another owner\'s integrates keeps its record', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    send(a, updateFrame(danglingDelete())); // a: parked for good
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    const bd = clientDoc();
    const bp = new Y.XmlElement('paragraph');
    bd.doc.getXmlFragment('default').insert(0, [bp]);
    bp.insert(0, [new Y.XmlText('b waits')]);
    send(b, updateFrame(bd.updates[1]));
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(second.userId) === true, 'b parked');
    b.socket.close(1000);
    send(a, step2Frame(bd.updates[0]));
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(second.userId) === false, 'b dropped');
    assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()], [owner.userId], 'a\'s record stays');
    assert.ok(getRoomForTest(page.id)!.doc.store.pendingDs !== null, 'a\'s delete is still parked');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

// re-review 2026-12-21 #4: growth is owned from the room's current state, so one account could split an oversized
// run across accepted batches and be refused (not banned) again and again, each time forcing a strict plus relaxed
// validation. Refusals now count per account and page: after REFUSALS_BEFORE_COOLDOWN within the window the account
// cannot open the page's collab session for the cooldown (the same suspension a ban uses, without an audit row, since
// nothing about the content is proven). Deterministic (a counter) and bounded (a capped map of recent refusals).
test('Sol2 #4: repeated size-limit refusals of one account escalate to a cooldown; one refusal does not', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  const sup = superClient();
  await sup.connect();
  try {
    const { owner, second, page, join, send } = await setup(app);
    const watcher = await join(second);
    let a = await join(owner);
    const ad = clientDoc();
    ad.doc.getXmlFragment('default').insert(0, [para('x'.repeat(100_000))]);
    send(a, updateFrame(ad.updates[0]));
    await until(() => (getRoomForTest(page.id)?.doc.getXmlFragment('default').length ?? 0) === 1, 'first half accepted');
    ((ad.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(100_000, 'y'.repeat(100_001));
    const second100k = ad.updates[ad.updates.length - 1];
    for (let i = 1; i <= REFUSALS_BEFORE_COOLDOWN; i++) {
      send(a, updateFrame(second100k));
      await until(() => a.closes.length > 0, `refusal ${i}`);
      assert.equal(collabRefusalCountForTest(page.id, owner.userId), i);
      assert.equal(isUserBannedFromCollab(page.id, owner.userId), i === REFUSALS_BEFORE_COOLDOWN, `cooldown only at ${REFUSALS_BEFORE_COOLDOWN}`);
      if (i < REFUSALS_BEFORE_COOLDOWN) a = await join(owner);
    }
    const ticket = await app.inject({ method: 'POST', url: '/collab/ticket', headers: { authorization: `Bearer ${owner.token}` }, payload: { pageId: page.id } });
    assert.equal(ticket.statusCode, 403, 'the account cannot reopen the page during the cooldown');
    assert.deepEqual(watcher.closes, [], 'the room stays up for everyone else');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(await auditActors(sup, page.id), [], 'a cooldown is not an audited ban');
  } finally {
    setCollabWriterForTest(null);
    await sup.end();
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #1: a disconnected owner\'s parked delete is dropped from the records when the deleted item arrives in another editor\'s batch', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    send(a, updateFrame(danglingDelete())); // a: parked for good
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [para('b deletes this')]);
    bd.doc.getXmlFragment('default').delete(0, 1);
    send(b, updateFrame(bd.updates[1])); // b parks a delete of an item the room lacks
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(second.userId) === true, 'b parked');
    b.socket.close(1000);
    send(a, updateFrame(bd.updates[0])); // the item arrives: b's delete applies
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(second.userId) === false, 'b dropped');
    assert.deepEqual([...getRoomForTest(page.id)!.parkedUpdates.keys()], [owner.userId]);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #2: a parked text over the length limit alone, completed by another editor, bans its owner; the completer is not', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [new Y.XmlElement('paragraph')]);
    const ad = clientDoc();
    Y.applyUpdate(ad.doc, bd.updates[0]);
    (ad.doc.getXmlFragment('default').get(0) as Y.XmlElement).insert(0, [new Y.XmlText('x'.repeat(200_001))]);
    send(a, updateFrame(ad.updates[1])); // parks: b's paragraph is not in the room
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    send(b, updateFrame(bd.updates[0])); // b's paragraph comes: a's text integrates, over the limit
    await until(() => a.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), true, 'the parked text was a\'s alone');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #2: when the other senders\' updates already fail without an owner\'s parked content, that owner is not named by it', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, workspaceId, join, send } = await setup(app);
    const third = await addEditor(app, owner, workspaceId, 'third');
    const a = await join(owner);
    const b1 = await join(second);
    const b2 = await join(third);
    const d2 = clientDoc();
    const p = new Y.XmlElement('paragraph');
    d2.doc.getXmlFragment('default').insert(0, [p]); // b2's paragraph, sent last
    const da = clientDoc();
    Y.applyUpdate(da.doc, d2.updates[0]);
    ((da.doc.getXmlFragment('default').get(0) as Y.XmlElement)).insert(0, [new Y.XmlText('benign')]);
    const d1 = clientDoc();
    Y.applyUpdate(d1.doc, d2.updates[0]);
    ((d1.doc.getXmlFragment('default').get(0) as Y.XmlElement)).insert(0, [new Y.XmlElement('script')]);
    send(a, updateFrame(da.updates[da.updates.length - 1])); // a parks benign text
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    send(b1, updateFrame(d1.updates[d1.updates.length - 1])); // one batch: b1's script parks, b2's paragraph completes both
    send(b2, updateFrame(d2.updates[0]));
    await until(() => a.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), true, 'b1 parked the script');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, 'a\'s parked text is benign');
    assert.equal(isUserBannedFromCollab(page.id, third.userId), false, 'b2 only supplied the paragraph');
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #2: replaying a parked owner is held to the attribution byte budget; over it the rejection is ambiguous', async () => {
  const app = buildApp();
  clearCollabTicketState();
  setCollabWriterForTest({ persistYdoc: async () => {} });
  try {
    const { owner, second, page, join, send } = await setup(app);
    const a = await join(owner);
    const b = await join(second);
    const bd = clientDoc();
    bd.doc.getXmlFragment('default').insert(0, [para('honest')]);
    const ad = clientDoc();
    Y.applyUpdate(ad.doc, bd.updates[0]);
    ad.doc.getXmlFragment('default').insert(1, [new Y.XmlElement('script')]);
    send(a, updateFrame(ad.updates[ad.updates.length - 1]));
    await until(() => getRoomForTest(page.id)?.parkedUpdates.has(owner.userId) === true, 'a parked');
    const integrated = encodeIntegratedState(getRoomForTest(page.id)!.doc).byteLength;
    // Enough for b's own replay, not for a's.
    setCollabWriterForTest({ persistYdoc: async () => {}, attributionBudget: { maxBytes: integrated + bd.updates[0].byteLength + 8 } });
    send(b, updateFrame(bd.updates[0]));
    await until(() => a.closes.length > 0, 'room poisoned');
    assert.equal(isUserBannedFromCollab(page.id, owner.userId), false, 'over budget: nobody is named');
    assert.equal(isUserBannedFromCollab(page.id, second.userId), false);
  } finally {
    setCollabWriterForTest(null);
    await closeAllCollabRooms();
    await app.close();
  }
});

test('Sol2 #4: the refusal counter keeps at most its cap of accounts, dropping the oldest', () => {
  clearCollabTicketState();
  for (let i = 0; i < 10_000; i++) noteCollabRefusal('page', `u${i}`);
  noteCollabRefusal('page', 'newest');
  assert.equal(collabRefusalCountForTest('page', 'u0'), 0, 'the oldest account was dropped');
  assert.equal(collabRefusalCountForTest('page', 'u1'), 1);
  assert.equal(collabRefusalCountForTest('page', 'newest'), 1);
  clearCollabTicketState();
});
