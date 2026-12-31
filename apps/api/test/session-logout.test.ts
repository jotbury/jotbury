// Pen test 2026-11-30 (L3): sign-out revoked only the presented refresh token, so the 15-minute access token
// kept working, could mint collab tickets, a ticket minted before sign-out still opened a socket, and an open
// socket kept writing. A SESSION is now one refresh-token family: login/register/invite-accept/password-change
// start a new session, a rotation carries the session to the new token, and logout revokes the WHOLE session.
// The auth middleware refuses access tokens of a dead session, the collab routes refuse tickets and sockets of
// a dead session, and the session's open sockets are closed synchronously right after the revoke commits.
//
// Every guard fails its test when removed:
//   1  requireAuth's session check        -> test 1 (old access token 401)
//   2  the ticket route's session gate    -> test 2 (pre-logout ticket refused 4001)
//   3  the logout socket close            -> test 3 (open socket 4003 at once)
//   4  rotation carrying the session id   -> test 4 (both access tokens live, one logout kills both)
//   5  legacy (no-sid) token tolerance    -> test 5 (sid-less token works end to end)
//   6  the in-flight join guards          -> test 6 (join during logout closes 4003, no ready)
//   7  the access-recheck session backstop-> test 7 (DB-only revocation closes the socket within one recheck)
//   8  logout's legacy (NULL session) path-> test 8 (a pre-change row revokes itself only)

import { test as nodeTest, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../src/app.ts';
import {
  closeAllCollabRooms,
  MSG_AWARENESS,
  MSG_SYNC,
  setCollabWriterForTest,
  setRecentSessionCloseForTest,
} from '../src/collab/rooms.ts';
import { closeSessionSockets } from '../src/collab/invalidate.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { hashRefreshToken, signAccessToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { logout } from '../src/auth/service.ts';
import { setRaceHookForTests } from '../src/auth/race-hook.ts';
import {
  type Actor,
  type App,
  SUPER_CFG,
  addMember,
  auth,
  createPage,
  registerActor,
  writeDoc,
  paragraph,
} from './guests-helpers.ts';

const test = (name: string, fn: (t: TestContext) => unknown | Promise<unknown>) =>
  nodeTest(name, { timeout: 30_000 }, fn as never);

let app: App;
let superC: pg.Client;
let baseWsUrl = '';

interface Client {
  ws: WebSocket;
  doc: Y.Doc;
  /** Every JSON control frame this socket received, in order. */
  control: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  synced: Promise<void>;
}

/** Connect a collab socket with a ticket; resolves at OPEN (the ready handshake is asserted by the caller). */
function connect(pageId: string, ticket: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const doc = new Y.Doc();
    const control: Array<Record<string, unknown>> = [];
    let markSynced: () => void = () => undefined;
    const synced = new Promise<void>((r) => {
      markSynced = r;
    });
    const ws = new WebSocket(`${baseWsUrl}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
      headers: { origin: baseWsUrl.replace(/^ws:/, 'http:') },
    });
    const closed = new Promise<{ code: number; reason: string }>((r) => {
      ws.on('close', (code: number, reason: Buffer) => r({ code, reason: reason.toString('utf8') }));
    });
    ws.binaryType = 'arraybuffer';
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
    ws.on('message', (msg: Buffer | ArrayBuffer, isBinary: boolean) => {
      if (!isBinary) {
        control.push(JSON.parse(msg.toString()) as Record<string, unknown>);
        return;
      }
      const bytes = new Uint8Array(msg as ArrayBuffer);
      const decoder = decoding.createDecoder(bytes);
      const type = decoding.readVarUint(decoder);
      if (type === MSG_AWARENESS) return;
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
      resolve({ ws, doc, control, closed, synced });
    });
    ws.on('error', reject);
  });
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms))]);
}

async function ticketFor(token: string, pageId: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/collab/ticket', headers: auth(token), payload: { pageId } });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as { ticket: string }).ticket;
}

async function loginAs(actor: Actor): Promise<{ accessToken: string; refreshToken: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: actor.email, password: 'password123' },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { accessToken: string; refreshToken: string };
}

async function logoutWith(refreshToken: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/logout', payload: { refreshToken } });
  assert.equal(res.statusCode, 200, res.body);
}

function me(token: string): Promise<number> {
  return app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(token) }).then((r) => r.statusCode);
}

/** Insert a paragraph with `text` on `c.doc` (the room relays it to the other clients while the socket is open). */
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

function docText(doc: Y.Doc): string {
  return doc.getXmlFragment('default').toString();
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  baseWsUrl = addr.replace(/^http:/, 'ws:');
  // Push the periodic access recheck far enough out that it never fires during a test (the session close must be
  // the only thing that closes a socket), except where a test says otherwise.
  setCollabWriterForTest({ accessRecheckMs: 600_000 });
});

after(async () => {
  setCollabWriterForTest(null);
  await closeAllCollabRooms();
  clearCollabTicketState();
  await app.close();
  await superC.end();
});

test('after logout the old access token is 401 on /me and /collab/ticket; a second session keeps working', async () => {
  const a = await registerActor(app, 'l3-t1');
  const page = await createPage(app, a, 'L3 T1');
  const s1 = await loginAs(a);
  const s2 = await loginAs(a);
  await logoutWith(s1.refreshToken);

  assert.equal(await me(s1.accessToken), 401);
  const tick1 = await app.inject({
    method: 'POST',
    url: '/api/collab/ticket',
    headers: auth(s1.accessToken),
    payload: { pageId: page },
  });
  assert.equal(tick1.statusCode, 401);

  assert.equal(await me(s2.accessToken), 200);
  await ticketFor(s2.accessToken, page); // asserts 200
});

test('a ticket minted before logout is refused at the socket (4001)', async () => {
  const a = await registerActor(app, 'l3-t2');
  const page = await createPage(app, a, 'L3 T2');
  const s1 = await loginAs(a);
  const ticket = await ticketFor(s1.accessToken, page);
  await logoutWith(s1.refreshToken);

  const c = await connect(page, ticket);
  const close = await within(c.closed, 5000, 'socket close');
  assert.equal(close.code, 4001);
});

test('an open socket of the signed-out session closes 4003 at once; its write never reaches the other session', async () => {
  const a = await registerActor(app, 'l3-t3');
  const page = await createPage(app, a, 'L3 T3');
  await writeDoc(app, a, page, paragraph('base'));
  const s1 = await loginAs(a);
  const s2 = await loginAs(a);
  const c1 = await connect(page, await ticketFor(s1.accessToken, page));
  const c2 = await connect(page, await ticketFor(s2.accessToken, page));
  await within(Promise.all([c1.synced, c2.synced]), 5000, 'sync');

  await logoutWith(s1.refreshToken);
  // The close must come from the synchronous closer, well under the 15 s recheck (which is pushed to 10 min here).
  const close1 = await within(c1.closed, 2000, 'signed-out socket close');
  assert.equal(close1.code, 4003);

  // A write from the signed-out session AFTER the logout response must never reach the other client.
  typeParagraph(c1, 'SHOULD-NOT-ARRIVE');
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!docText(c2.doc).includes('SHOULD-NOT-ARRIVE'));
  // The other session's socket stays open.
  assert.equal(c2.ws.readyState, WebSocket.OPEN);
});

test('refresh rotation keeps the session: both access tokens work, one logout with the new token kills both', async () => {
  const a = await registerActor(app, 'l3-t4');
  const s1 = await loginAs(a);
  const ref = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: s1.refreshToken } });
  assert.equal(ref.statusCode, 200, ref.body);
  const s2 = JSON.parse(ref.body) as { accessToken: string; refreshToken: string };

  assert.equal(await me(s2.accessToken), 200);
  // The pre-rotation access token is still inside the SAME live session.
  assert.equal(await me(s1.accessToken), 200);

  await logoutWith(s2.refreshToken);
  assert.equal(await me(s1.accessToken), 401);
  assert.equal(await me(s2.accessToken), 401);
});

test('an access token without a sid (legacy, signed before sessions existed) still works end to end', async () => {
  const a = await registerActor(app, 'l3-t5');
  const page = await createPage(app, a, 'L3 T5');
  // A freshly registered account has credential_version 0; signing without a sid reproduces a pre-change token.
  const legacy = signAccessToken({ sub: a.userId, email: a.email, resetPending: false, cv: 0 }, 15 * 60);
  assert.equal(await me(legacy), 200);
  const ticket = await ticketFor(legacy, page);
  const c = await connect(page, ticket);
  await within(c.synced, 5000, 'sync');
  assert.ok(c.control.some((m) => m.type === 'ready'), 'the legacy socket reaches ready');
});

test('a join in flight during logout is refused (4003, no ready)', async () => {
  const a = await registerActor(app, 'l3-t6');
  const page = await createPage(app, a, 'L3 T6');
  const s1 = await loginAs(a);
  const ticket = await ticketFor(s1.accessToken, page);

  // The room does not exist yet, so the hook fires while THIS join is loading it — the logout commits mid-join,
  // exactly like the real route would (service logout + socket close after the revoke commits).
  setCollabWriterForTest({
    accessRecheckMs: 600_000,
    afterRoomStateLoad: async () => {
      const sid = await logout(s1.refreshToken);
      if (sid) closeSessionSockets(sid, 'signed out');
    },
  });
  try {
    const c = await connect(page, ticket); // resolves at open; the close lands after
    const close = await within(c.closed, 5000, 'in-flight join close');
    assert.equal(close.code, 4003);
    assert.ok(!c.control.some((m) => m.type === 'ready'), 'no ready frame may arrive');
  } finally {
    setCollabWriterForTest({ accessRecheckMs: 600_000 });
  }
});

test('the access-recheck backstop closes a socket whose session died in the DB without a closer call', async () => {
  const a = await registerActor(app, 'l3-t7');
  const page = await createPage(app, a, 'L3 T7');
  setCollabWriterForTest({ accessRecheckMs: 200 });
  try {
    const s1 = await loginAs(a);
    const c1 = await connect(page, await ticketFor(s1.accessToken, page));
    await within(c1.synced, 5000, 'sync');

    // Revoke the session's refresh rows directly, without the closer: only the periodic recheck can see it.
    const update = await superC.query(
      `UPDATE refresh_tokens SET revoked_at = NOW(), expires_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [a.userId],
    );
    assert.ok((update.rowCount ?? 0) >= 1, 'sanity: the session had a live refresh row');

    const close = await within(c1.closed, 2000, 'backstop close');
    assert.equal(close.code, 4003);
    assert.equal(close.reason, 'signed out');
  } finally {
    setCollabWriterForTest({ accessRecheckMs: 600_000 });
  }
});

test('logging out with a pre-change refresh token (session_id NULL) revokes only that one row', async () => {
  const a = await registerActor(app, 'l3-t8');
  // Plant a refresh token row exactly as the pre-change schema wrote it: no session_id. The raw token is what the
  // client would present; only its SHA-256 hash is stored.
  const legacyRaw = `legacy-pre-change-refresh-token-${randomUUID()}`;
  await superC.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at)
     VALUES (gen_random_uuid(), $1, $2, NOW() + INTERVAL '30 days', NULL, NOW())`,
    [a.userId, hashRefreshToken(legacyRaw)],
  );
  // The account also has a real (session-bearing) login, which the legacy logout must NOT touch.
  const live = await loginAs(a);

  await logoutWith(legacyRaw);

  // The legacy row is revoked...
  const legacyRow = await superC.query<{ revoked_at: string }>(
    `SELECT revoked_at FROM refresh_tokens WHERE token_hash = $1`,
    [hashRefreshToken(legacyRaw)],
  );
  assert.ok(legacyRow.rows[0].revoked_at, 'the pre-change row is revoked');
  // ...and the account's real session is untouched: its access token and refresh token still work.
  assert.equal(await me(live.accessToken), 200);
  const ref = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: live.refreshToken } });
  assert.equal(ref.statusCode, 200, ref.body);
});

test('a logout racing a refresh of the same session ends the session (no row survives the race)', async () => {
  // The refresh is paused right after it claimed (revoked) the old row and before it inserts the new one; the logout
  // starts then. Under the shared credential lock the logout waits for the rotation and then revokes the NEW row too.
  // Without the lock its UPDATE cannot see the row the rotation inserts, and the session would survive.
  const a = await registerActor(app, 'l3-race');
  const s1 = await loginAs(a);
  let logoutDone: Promise<void> | null = null;
  setRaceHookForTests(async (p) => {
    if (p !== 'refresh:claimed' || logoutDone) return;
    let finished = false;
    logoutDone = logoutWith(s1.refreshToken).then(() => {
      finished = true;
    });
    // Continue once the logout finished (nothing serialised it) or is waiting on a lock held by this refresh.
    for (;;) {
      if (finished) return;
      const waiting = await superC.query(
        `SELECT 1 FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      if (waiting.rowCount) return;
      await new Promise((r) => setImmediate(r));
    }
  });
  let s2: { accessToken: string; refreshToken: string };
  try {
    const ref = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: s1.refreshToken } });
    assert.equal(ref.statusCode, 200, ref.body);
    s2 = JSON.parse(ref.body) as { accessToken: string; refreshToken: string };
    await logoutDone;
  } finally {
    setRaceHookForTests(null);
  }
  assert.equal(await me(s2.accessToken), 401, 'the rotated access token died with the session');
  const again = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: s2.refreshToken } });
  assert.equal(again.statusCode, 401, 'the rotated refresh token died with the session');
});

test('logging out with a refresh token already spent by rotation still ends its session', async () => {
  const a = await registerActor(app, 'l3-spent');
  const s1 = await loginAs(a);
  const ref = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: s1.refreshToken } });
  assert.equal(ref.statusCode, 200, ref.body);
  const s2 = JSON.parse(ref.body) as { accessToken: string; refreshToken: string };
  assert.equal(await me(s2.accessToken), 200);
  await logoutWith(s1.refreshToken);
  assert.equal(await me(s2.accessToken), 401, 'the session ended although the presented token was the spent one');
});

test('join guard, counter only: a socket close for the session DURING the join is refused even though the session is still live', async () => {
  // No revoke in the database: the pre-publish liveness re-check passes, so only the session close counter (moved by
  // the close that lands mid-join) can refuse this join.
  const a = await registerActor(app, 'l3-cnt');
  const page = await createPage(app, a, 'L3 counter only');
  const s1 = await loginAs(a);
  const sid = verifyAccessToken(s1.accessToken).sid!;
  const ticket = await ticketFor(s1.accessToken, page);
  setCollabWriterForTest({
    accessRecheckMs: 600_000,
    afterRoomStateLoad: async () => {
      closeSessionSockets(sid, 'signed out');
    },
  });
  try {
    const c = await connect(page, ticket);
    const close = await within(c.closed, 5000, 'counter-only close');
    assert.equal(close.code, 4003);
    assert.ok(!c.control.some((m) => m.type === 'ready'), 'no ready frame may arrive');
  } finally {
    setCollabWriterForTest({ accessRecheckMs: 600_000 });
  }
  assert.equal(await me(s1.accessToken), 200, 'the session itself is still live');
});

test('join guard, re-check only: a session marked closed BEFORE the join and revoked in the DB during it is refused', async () => {
  // The close is recorded before the join starts (so the counter does not move during the join) and the session is
  // still live at the route's ticket check; it dies in the database mid-join. Only the pre-publish liveness re-check,
  // which runs because of the recent close, can refuse this join.
  const a = await registerActor(app, 'l3-rck');
  const page = await createPage(app, a, 'L3 recheck only');
  const s1 = await loginAs(a);
  const sid = verifyAccessToken(s1.accessToken).sid!;
  const ticket = await ticketFor(s1.accessToken, page);
  closeSessionSockets(sid, 'signed out');
  setCollabWriterForTest({
    accessRecheckMs: 600_000,
    afterRoomStateLoad: async () => {
      await superC.query(
        `UPDATE refresh_tokens SET revoked_at = (now() AT TIME ZONE 'UTC') WHERE session_id = $1::uuid AND revoked_at IS NULL`,
        [sid],
      );
    },
  });
  try {
    const c = await connect(page, ticket);
    const close = await within(c.closed, 5000, 'recheck-only close');
    assert.equal(close.code, 4003);
    assert.ok(!c.control.some((m) => m.type === 'ready'), 'no ready frame may arrive');
  } finally {
    setCollabWriterForTest({ accessRecheckMs: 600_000 });
  }
});

test('refreshing a pre-change refresh token (session_id NULL) starts a session that the next logout ends', async () => {
  const a = await registerActor(app, 'l3-legacy-refresh');
  const legacyRaw = `legacy-refresh-${randomUUID()}`;
  await superC.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, revoked_at, created_at)
     VALUES (gen_random_uuid(), $1, $2, (now() AT TIME ZONE 'UTC') + INTERVAL '30 days', NULL, (now() AT TIME ZONE 'UTC'))`,
    [a.userId, hashRefreshToken(legacyRaw)],
  );
  const ref = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: legacyRaw } });
  assert.equal(ref.statusCode, 200, ref.body);
  const s2 = JSON.parse(ref.body) as { accessToken: string; refreshToken: string };
  const sid = verifyAccessToken(s2.accessToken).sid;
  assert.ok(sid, 'the rotation started a session');
  assert.equal(await me(s2.accessToken), 200);
  await logoutWith(s2.refreshToken);
  assert.equal(await me(s2.accessToken), 401, 'the new session ends on logout');
});

test('an EXPIRED recent-close marker (older than 60 s) does not trigger the pre-publish re-check', async () => {
  // The session dies in the database during the join, but its only recent-close marker is 61 s old and the close
  // counter does not move: the join is published (the 15 s backstop, pushed far out here, would close it later).
  // With the expiry check inverted or removed, the stale marker would trigger the re-check and refuse the join.
  const a = await registerActor(app, 'l3-ttl');
  const page = await createPage(app, a, 'L3 ttl');
  const s1 = await loginAs(a);
  const sid = verifyAccessToken(s1.accessToken).sid!;
  const ticket = await ticketFor(s1.accessToken, page);
  setRecentSessionCloseForTest(sid, Date.now() - 61_000);
  setCollabWriterForTest({
    accessRecheckMs: 600_000,
    afterRoomStateLoad: async () => {
      await superC.query(
        `UPDATE refresh_tokens SET revoked_at = (now() AT TIME ZONE 'UTC') WHERE session_id = $1::uuid AND revoked_at IS NULL`,
        [sid],
      );
    },
  });
  try {
    const c = await connect(page, ticket);
    await within(c.synced, 5000, 'ttl: the join is published and syncs');
    assert.equal(c.ws.readyState, WebSocket.OPEN, 'ttl: the socket stays open');
    c.ws.close();
    await within(c.closed, 3000, 'ttl: close');
  } finally {
    setCollabWriterForTest({ accessRecheckMs: 600_000 });
  }
});

test('setRecentSessionCloseForTest refuses to run outside NODE_ENV=test', () => {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => setRecentSessionCloseForTest('x', 0), /only allowed when NODE_ENV=test/);
  } finally {
    process.env.NODE_ENV = saved;
  }
});

test('removal from one workspace closes the user\'s sockets in EVERY workspace at once (decision: keep it)', async () => {
  const owner = await registerActor(app, 'l3-rm-owner');
  const u = await registerActor(app, 'l3-rm-user');
  await addMember(app, owner, u, 'editor');
  const s1 = await loginAs(u);
  // A page in the user's OWN workspace (not the one they are removed from).
  const own = await createPage(app, { ...u, token: s1.accessToken }, 'L3 removal own ws');
  const c = await connect(own, await ticketFor(s1.accessToken, own));
  await within(c.synced, 5000, 'removal: sync');
  const del = await app.inject({
    method: 'DELETE',
    url: `/api/workspaces/${owner.workspaceId}/members/${u.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(del.statusCode, 200, del.body);
  const closed = await within(c.closed, 2000, 'removal: the own-workspace socket closes at once');
  assert.equal(closed.code, 4003);
  assert.equal(await me(s1.accessToken), 401, 'signed out everywhere');
});

test('a member removal racing a refresh of that member ends the rotated session too (credential lock)', async () => {
  const owner = await registerActor(app, 'l3-rmr-owner');
  const u = await registerActor(app, 'l3-rmr-user');
  await addMember(app, owner, u, 'viewer');
  const s1 = await loginAs(u);
  let removalDone: Promise<void> | null = null;
  setRaceHookForTests(async (p) => {
    if (p !== 'refresh:claimed' || removalDone) return;
    let finished = false;
    removalDone = app
      .inject({
        method: 'DELETE',
        url: `/api/workspaces/${owner.workspaceId}/members/${u.userId}`,
        headers: auth(owner.token),
      })
      .then((r) => {
        assert.equal(r.statusCode, 200, r.body);
        finished = true;
      });
    for (;;) {
      if (finished) return;
      const waiting = await superC.query(
        `SELECT 1 FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      if (waiting.rowCount) return;
      await new Promise((r) => setImmediate(r));
    }
  });
  let s2: { accessToken: string; refreshToken: string };
  try {
    const ref = await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refreshToken: s1.refreshToken } });
    assert.equal(ref.statusCode, 200, ref.body);
    s2 = JSON.parse(ref.body) as { accessToken: string; refreshToken: string };
    await removalDone;
  } finally {
    setRaceHookForTests(null);
  }
  assert.equal(await me(s2.accessToken), 401, 'the rotated session ended with the removal');
});
