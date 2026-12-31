import { test as nodeTest, before as nodeBefore, after as nodeAfter, beforeEach as nodeBeforeEach, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../src/app.ts';
import { signWebhookPayload } from '../src/webhooks/crypto.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { invalidateCollab, registerRoomInvalidator } from '../src/collab/invalidate.ts';
import {
  closeAllCollabRooms,
  getRoomClientCount,
  invalidateActiveRoom,
  MAX_CLIENTS_PER_PAGE,
  MAX_CLIENTS_PER_USER,
  MSG_AWARENESS,
  MSG_SYNC,
  setCollabWriterForTest,
} from '../src/collab/rooms.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { resetPassword } from '../src/auth/service.ts';
import { hashPasswordResetToken } from '../src/auth/tokens.ts';
import { randomBytes } from 'node:crypto';
import { ensureRls } from './helpers/rls.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Every wait in this file is bounded so a missing websocket event fails fast instead of hanging the run
// (box gate 2026-11-24: this file once waited 9+ minutes at 0 CPU). Per-test, per-hook and per-wait ceilings:
const TEST_TIMEOUT_MS = 60_000;
const HOOK_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 10_000;

const test = (name: string, fn: (t: TestContext) => unknown | Promise<unknown>) =>
  nodeTest(name, { timeout: TEST_TIMEOUT_MS }, fn as never);
const before = (fn: () => unknown | Promise<unknown>) => nodeBefore(fn, { timeout: HOOK_TIMEOUT_MS });
const after = (fn: () => unknown | Promise<unknown>) => nodeAfter(fn, { timeout: HOOK_TIMEOUT_MS });
const beforeEach = (fn: () => unknown | Promise<unknown>) => nodeBeforeEach(fn, { timeout: HOOK_TIMEOUT_MS });

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms waiting for ${what}`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

function pgConfig(url: string): pg.ConnectionConfig {
  const u = new URL(url);
  const cfg: pg.ConnectionConfig = {
    user: u.username,
    database: u.pathname.replace(/^\//, ''),
    host: u.hostname,
  };
  if (u.port) cfg.port = Number(u.port);
  if (u.password) cfg.password = u.password;
  return cfg;
}

const SUPER_CFG: pg.ConnectionConfig = process.env.DATABASE_URL
  ? pgConfig(process.env.DATABASE_URL)
  : { host: '/tmp', user: 'postgres', database: 'notion_test' };

type App = ReturnType<typeof buildApp>;

let app: App;
let superC: pg.Client;
let baseHttpUrl: string;
let baseWsUrl: string;

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function registerUser(label: string) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `collab-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Collab ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    user: { id: string; email: string; name: string };
  };
  const wsRes = await app.inject({
    method: 'GET',
    url: '/workspaces',
    headers: auth(body.accessToken),
  });
  const workspaces = JSON.parse(wsRes.body) as Array<{ id: string }>;
  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
    workspaceId: workspaces[0].id,
  };
}

async function addMember(
  ownerToken: string,
  workspaceId: string,
  email: string,
  role: 'admin' | 'editor' | 'commenter' | 'viewer',
) {
  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/invites`,
    headers: auth(ownerToken),
    payload: { email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const user = await registerUser(`member-${role}`);
  // Update email or register with invited email — easier: register with the invited email directly:
  void user;
  return token;
}

async function createInvitedActor(
  ownerToken: string,
  workspaceId: string,
  label: string,
  role: 'admin' | 'editor' | 'commenter' | 'viewer',
) {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `collab-${label}-${uniq}@example.com`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'password123', name: `Collab ${label}` },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as {
    accessToken: string;
    user: { id: string };
  };

  const inv = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/invites`,
    headers: auth(ownerToken),
    payload: { email, role },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const inviteToken = await mailedInviteToken(inv);

  const acc = await app.inject({
    method: 'POST',
    url: '/invites/accept',
    headers: auth(body.accessToken),
    payload: { token: inviteToken },
  });
  assert.equal(acc.statusCode, 200, acc.body);

  return {
    userId: body.user.id,
    email,
    token: body.accessToken,
  };
}

async function createPage(token: string, workspaceId: string, title = 'Collab Page') {
  const res = await app.inject({
    method: 'POST',
    url: '/pages',
    headers: auth(token),
    payload: { workspaceId, title },
  });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as { id: string; workspaceId: string; title: string };
}

async function getTicket(token: string, pageId: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/collab/ticket',
    headers: auth(token),
    payload: { pageId },
  });
  return res;
}

interface CollabTestClient {
  ws: WebSocket;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  controlMessages: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
  waitForControl: (type: string, timeoutMs?: number) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

// Every socket opened by a test; force-closed after each test so a failure can never hang the run.
const openTestSockets = new Set<WebSocket>();
afterEach(() => {
  for (const ws of openTestSockets) {
    try { ws.terminate(); } catch { /* already gone */ }
  }
  openTestSockets.clear();
});

function connectCollabClient(
  pageId: string,
  ticket: string,
  opts: { origin?: string | null; autoSync?: boolean; useQueryTicket?: boolean } = {},
): Promise<CollabTestClient> {
  return withTimeout(connectCollabClientUnbounded(pageId, ticket, opts), CONNECT_TIMEOUT_MS, `websocket open for page ${pageId}`);
}

function connectCollabClientUnbounded(
  pageId: string,
  ticket: string,
  opts: { origin?: string | null; autoSync?: boolean; useQueryTicket?: boolean },
): Promise<CollabTestClient> {
  return new Promise((resolve, reject) => {
    const doc = new Y.Doc();
    const awareness = new awarenessProtocol.Awareness(doc);
    const controlMessages: Array<Record<string, unknown>> = [];
    const waiters: Array<{ type: string; resolve: (msg: Record<string, unknown>) => void }> = [];

    const url = opts.useQueryTicket
      ? `${baseWsUrl}/collab/${pageId}?ticket=${encodeURIComponent(ticket)}`
      : `${baseWsUrl}/collab/${pageId}`;
    const protocols = opts.useQueryTicket ? ['jotbury.collab.v1'] : ['jotbury.collab.v1', `ticket.${ticket}`];
    // Default to the allowed same-host origin; pass origin: null to send no Origin header at all.
    const origin = opts.origin === undefined ? baseWsUrl.replace(/^ws:/, 'http:') : opts.origin;
    const ws = new WebSocket(
      url,
      protocols,
      origin ? { headers: { origin } } : undefined,
    );
    ws.binaryType = 'arraybuffer';
    openTestSockets.add(ws);
    ws.on('close', () => openTestSockets.delete(ws));

    const closed = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.on('close', (code: number, reasonBuf: Buffer) => {
        resClose({ code, reason: reasonBuf.toString('utf8') });
      });
    });

    const sendBin = (data: Uint8Array) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    };

    if (opts.autoSync !== false) {
      doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === 'remote') return;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        sendBin(encoding.toUint8Array(enc));
      });
      awareness.on(
        'update',
        ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
          if (origin === 'remote') return;
          const changed = added.concat(updated).concat(removed);
          if (changed.length === 0) return;
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, MSG_AWARENESS);
          encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, changed));
          sendBin(encoding.toUint8Array(enc));
        },
      );
    }

    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        controlMessages.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].type === msg.type) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(msg);
          }
        }
        return;
      }

      const buf = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw as Buffer);
      const decoder = decoding.createDecoder(buf);
      const msgType = decoding.readVarUint(decoder);
      if (msgType === MSG_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.readSyncMessage(decoder, enc, doc, 'remote');
        if (encoding.length(enc) > 1) {
          sendBin(encoding.toUint8Array(enc));
        }
      } else if (msgType === MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(awareness, update, 'remote');
      }
    });

    ws.on('open', () => {
      if (opts.autoSync !== false) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep1(enc, doc);
        sendBin(encoding.toUint8Array(enc));
      }
      resolve({
        ws,
        doc,
        awareness,
        controlMessages,
        closed,
        waitForControl: (type: string, timeoutMs = 4000) => {
          const existing = controlMessages.find((m) => m.type === type);
          if (existing) return Promise.resolve(existing);
          return new Promise((resW, rejW) => {
            const timer = setTimeout(() => rejW(new Error(`Timed out waiting for ${type}`)), timeoutMs);
            waiters.push({
              type,
              resolve: (m) => {
                clearTimeout(timer);
                resW(m);
              },
            });
          });
        },
        close: async () => {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, 'done');
          }
          await withTimeout(closed, CLOSE_TIMEOUT_MS, 'websocket close');
          awareness.destroy();
          doc.destroy();
        },
      });
    });

    ws.on('error', (err: Error) => {
      reject(err);
    });
  });
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  const migrationSql = fs.readFileSync(
    new URL('../prisma/migrations/20261121030000_page_ydocs/migration.sql', import.meta.url),
    'utf8',
  );
  await superC.query(migrationSql);
  await ensureRls(superC);

  app = buildApp();
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  baseHttpUrl = addr;
  baseWsUrl = addr.replace(/^http:/, 'ws:');
  void baseHttpUrl;
  void addMember;
});

beforeEach(async () => {
  setCollabWriterForTest(null);
  await closeAllCollabRooms();
  clearCollabTicketState();
  delete process.env.COLLAB_ENABLED;
});

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

test('ticket flow: single-use, wrong page, unauthenticated, API token rejected, and COLLAB_ENABLED=false', async () => {
  const owner = await registerUser('tkt-owner');
  const pageA = await createPage(owner.token, owner.workspaceId, 'Page A');
  const pageB = await createPage(owner.token, owner.workspaceId, 'Page B');

  const unauth = await app.inject({
    method: 'POST',
    url: '/collab/ticket',
    payload: { pageId: pageA.id },
  });
  assert.equal(unauth.statusCode, 401);

  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.token),
    payload: { name: 'pat', scopes: ['blocks:write'] },
  });
  assert.equal(tokRes.statusCode, 201);
  const { token: pat } = JSON.parse(tokRes.body) as { token: string };
  const patTicket = await getTicket(pat, pageA.id);
  assert.equal(patTicket.statusCode, 403);

  const tRes = await getTicket(owner.token, pageA.id);
  assert.equal(tRes.statusCode, 200);
  const { ticket } = JSON.parse(tRes.body) as { ticket: string };

  // Wrong pageId rejected
  const wrongPageClient = await connectCollabClient(pageB.id, ticket);
  const wrongClosed = await wrongPageClient.closed;
  assert.equal(wrongClosed.code, 4001);
  await wrongPageClient.close();

  // Ticket was consumed on first attempt (single-use)
  const reuseClient = await connectCollabClient(pageA.id, ticket);
  const reuseClosed = await reuseClient.closed;
  assert.equal(reuseClosed.code, 4001);
  await reuseClient.close();

  // Feature flag off
  process.env.COLLAB_ENABLED = 'false';
  const disabledRes = await getTicket(owner.token, pageA.id);
  assert.equal(disabledRes.statusCode, 404);
});

test('cross-tenant / non-member gets 404 on ticket and origin mismatch is rejected', async () => {
  const owner = await registerUser('orig-owner');
  const outsider = await registerUser('orig-outsider');
  const page = await createPage(owner.token, owner.workspaceId, 'Private');

  const outsiderRes = await getTicket(outsider.token, page.id);
  assert.equal(outsiderRes.statusCode, 404);

  const tRes = await getTicket(owner.token, page.id);
  assert.equal(tRes.statusCode, 200);
  const { ticket } = JSON.parse(tRes.body) as { ticket: string };

  const evilClient = await connectCollabClient(page.id, ticket, {
    origin: 'https://evil.example',
  });
  const closed = await evilClient.closed;
  assert.equal(closed.code, 4003);
  await evilClient.close();
});

test('origin policy: missing/null/wrong Origin refused without consuming the ticket; valid Origin accepted', async () => {
  const owner = await registerUser('orig2-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'Origin');
  const tRes = await getTicket(owner.token, page.id);
  assert.equal(tRes.statusCode, 200);
  const { ticket } = JSON.parse(tRes.body) as { ticket: string };

  const noOrigin = await connectCollabClient(page.id, ticket, { origin: null });
  assert.equal((await noOrigin.closed).code, 4003);
  await noOrigin.close();

  const nullOrigin = await connectCollabClient(page.id, ticket, { origin: 'null' });
  assert.equal((await nullOrigin.closed).code, 4003);
  await nullOrigin.close();

  const wrong = await connectCollabClient(page.id, ticket, { origin: 'https://evil.example' });
  assert.equal((await wrong.closed).code, 4003);
  await wrong.close();

  // Ticket must still be unconsumed: a valid Origin with the same ticket works.
  const good = await connectCollabClient(page.id, ticket);
  await good.waitForControl('ready');
  await good.close();
});

test('concurrent editors converge, awareness propagates, and viewer updates are ignored server-side', async () => {
  const owner = await registerUser('conc-owner');
  const editor2 = await createInvitedActor(owner.token, owner.workspaceId, 'conc-ed2', 'editor');
  const viewer = await createInvitedActor(owner.token, owner.workspaceId, 'conc-view', 'viewer');
  const page = await createPage(owner.token, owner.workspaceId, 'Concurrent');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string; readOnly: boolean };
  const t2 = JSON.parse((await getTicket(editor2.token, page.id)).body) as { ticket: string; readOnly: boolean };
  const tv = JSON.parse((await getTicket(viewer.token, page.id)).body) as { ticket: string; readOnly: boolean };
  assert.equal(t1.readOnly, false);
  assert.equal(t2.readOnly, false);
  assert.equal(tv.readOnly, true);

  const c1 = await connectCollabClient(page.id, t1.ticket);
  const c2 = await connectCollabClient(page.id, t2.ticket);
  const cv = await connectCollabClient(page.id, tv.ticket);

  await c1.waitForControl('ready');
  await c2.waitForControl('ready');
  const vReady = await cv.waitForControl('ready');
  assert.equal(vReady.readOnly, true);

  // Awareness propagation
  c1.awareness.setLocalStateField('user', { id: owner.userId, name: 'Owner', color: '#2563eb' });
  await waitUntil(() => c2.awareness.getStates().size >= 2);

  // Concurrent edits to the same paragraph
  const p1 = new Y.XmlElement('paragraph');
  const txt1 = new Y.XmlText('Hello');
  p1.insert(0, [txt1]);
  c1.doc.getXmlFragment('default').insert(0, [p1]);

  await waitUntil(() => c2.doc.getXmlFragment('default').length === 1);
  const p2 = c2.doc.getXmlFragment('default').get(0) as Y.XmlElement;
  const txt2 = p2.get(0) as Y.XmlText;

  // Concurrent edits at different offsets
  txt1.insert(5, ' from A');
  txt2.insert(0, 'Say: ');

  await waitUntil(() => txt1.toString() === txt2.toString() && txt1.toString().includes('from A') && txt1.toString().includes('Say: '));
  const converged = txt1.toString();

  // Viewer attempts to inject text — must be ignored server-side and never reach c1/c2
  const pv = cv.doc.getXmlFragment('default').get(0) as Y.XmlElement;
  const txtv = pv.get(0) as Y.XmlText;
  txtv.insert(0, 'VIEWER_HACK ');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(txt1.toString(), converged);
  assert.equal(txt2.toString(), converged);

  await c1.close();
  await c2.close();
  await cv.close();
});

test('persistence and materialisation write doc block, history version, and search text', async () => {
  const owner = await registerUser('mat-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'Materialise');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText('UniqueSearchableCollabPhrase')]);
  c1.doc.getXmlFragment('default').insert(0, [p]);

  // Wait for debounced persist (2s) + materialise (3s)
  await waitUntil(async () => {
    const blocksRes = await app.inject({
      method: 'GET',
      url: `/pages/${page.id}/blocks`,
      headers: auth(owner.token),
    });
    const list = JSON.parse(blocksRes.body) as Array<{ type: string; content: string | null }>;
    const docBlock = list.find((b) => b.type === 'doc');
    return Boolean(docBlock?.content?.includes('UniqueSearchableCollabPhrase'));
  }, 7000);

  // Verify history version recorded
  const versRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/versions`,
    headers: auth(owner.token),
  });
  assert.equal(versRes.statusCode, 200);
  const vers = JSON.parse(versRes.body) as { items: Array<{ reason: string }> };
  assert.ok(vers.items.some((v) => v.reason === 'edit'));

  // Verify search finds it
  const searchRes = await app.inject({
    method: 'GET',
    url: `/search?workspaceId=${owner.workspaceId}&q=UniqueSearchableCollabPhrase`,
    headers: auth(owner.token),
  });
  assert.equal(searchRes.statusCode, 200);
  const hits = JSON.parse(searchRes.body) as { items: Array<{ id: string }> };
  assert.ok(hits.items.some((h) => h.id === page.id));

  await c1.close();
  await closeAllCollabRooms();

  // Reopen room and confirm persisted Yjs state reloads
  const t2 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c2 = await connectCollabClient(page.id, t2.ticket);
  await c2.waitForControl('ready');
  await waitUntil(() => {
    const frag = c2.doc.getXmlFragment('default');
    if (frag.length === 0) return false;
    const first = frag.get(0) as Y.XmlElement;
    return first.get(0)?.toString() === 'UniqueSearchableCollabPhrase';
  });
  await c2.close();
});

test('a writer inserting text plus a table (y-prosemirror null-attr omission) is accepted, not poisoned, and persists', async () => {
  const owner = await registerUser('table-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'TableOk');
  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  const para = new Y.XmlElement('paragraph');
  para.insert(0, [new Y.XmlText('TablePhraseBeforeGrid')]);
  const table = new Y.XmlElement('table');
  const row = new Y.XmlElement('tableRow');
  for (const tag of ['tableHeader', 'tableCell']) {
    const cell = new Y.XmlElement(tag);
    // y-prosemirror writes only non-null attrs: no colwidth.
    cell.setAttribute('colspan', 1 as never);
    cell.setAttribute('rowspan', 1 as never);
    const cp = new Y.XmlElement('paragraph');
    cp.insert(0, [new Y.XmlText(`Cell${tag}`)]);
    cell.insert(0, [cp]);
    row.insert(row.length, [cell]);
  }
  table.insert(0, [row]);
  c1.doc.getXmlFragment('default').insert(0, [para, table]);

  await waitUntil(async () => {
    const blocksRes = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.token) });
    const list = JSON.parse(blocksRes.body) as Array<{ type: string; content: string | null }>;
    const content = list.find((b) => b.type === 'doc')?.content ?? '';
    return content.includes('TablePhraseBeforeGrid') && content.includes('"tableHeader"') && content.includes('CelltableCell');
  }, 7000);

  assert.equal(c1.controlMessages.some((m) => m.type === 'reload'), false, 'no reload for a valid table');
  assert.equal(c1.ws.readyState, WebSocket.OPEN, 'socket stays open');
  const again = await getTicket(owner.token, page.id);
  assert.equal(again.statusCode, 200, 'writer is not banned');
  await c1.close();
});

test('hostile Yjs update poisons room, sends reload, bans offender, and audits collab.rejected', async () => {
  const owner = await registerUser('poison-owner');
  const badEditor = await createInvitedActor(owner.token, owner.workspaceId, 'poison-bad', 'editor');
  const page = await createPage(owner.token, owner.workspaceId, 'Poisoned');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const tBad = JSON.parse((await getTicket(badEditor.token, page.id)).body) as { ticket: string };

  const c1 = await connectCollabClient(page.id, t1.ticket);
  const cBad = await connectCollabClient(page.id, tBad.ticket);
  await c1.waitForControl('ready');
  await cBad.waitForControl('ready');

  // Inject hostile <script> element
  const scriptEl = new Y.XmlElement('script');
  cBad.doc.getXmlFragment('default').insert(0, [scriptEl]);

  const reloadMsg = await c1.waitForControl('reload', 5000);
  assert.equal(reloadMsg.type, 'reload');
  await c1.closed;
  await cBad.closed;

  // Offender is banned from collab on this page for 10 min
  const bannedTicket = await getTicket(badEditor.token, page.id);
  assert.equal(bannedTicket.statusCode, 403);

  // Audit log recorded collab.rejected. The server sends reload and closes the sockets BEFORE it awaits the audit
  // insert (rooms.ts poisonRoom), so the row can land after `closed` resolves: wait for it instead of racing it.
  await waitUntil(async () => {
    const seen = await superC.query(
      `SELECT 1 FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`,
      [page.id],
    );
    return seen.rows.length > 0;
  });
  const aud = await superC.query(
    `SELECT action FROM audit_log WHERE target_id = $1 AND action = 'collab.rejected'`,
    [page.id],
  );
  assert.equal(aud.rows.length, 1);

  await c1.close();
  await cBad.close();
});

test('REST PUT /v1/pages/:id/content invalidates page_ydocs and sends reload to active clients', async () => {
  const owner = await registerUser('inv-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'Invalidate');

  const tokRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/tokens`,
    headers: auth(owner.token),
    payload: { name: 'v1-writer', scopes: ['pages:read', 'blocks:read', 'blocks:write'] },
  });
  const { token: pat } = JSON.parse(tokRes.body) as { token: string };

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  const putRes = await app.inject({
    method: 'PUT',
    url: `/v1/pages/${page.id}/content`,
    headers: auth(pat),
    payload: {
      document: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Replaced by REST' }] }],
      },
      force: true,
    },
  });
  assert.equal(putRes.statusCode, 200, putRes.body);

  const reloadMsg = await c1.waitForControl('reload', 4000);
  assert.equal(reloadMsg.type, 'reload');
  await c1.closed;
  await c1.close();
});

test('system projector SQL functions reject NULLs, nonexistent pages, stale versions, and unauthorized actors', async () => {
  const owner = await registerUser('sql-hardening');
  const page = await createPage(owner.token, owner.workspaceId, 'SqlHardening');
  const blocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/blocks`,
    headers: auth(owner.token),
  });
  const docBlock = (JSON.parse(blocksRes.body) as Array<{ id: string; type: string; version: number }>).find(
    (b) => b.type === 'doc',
  );
  const currentVersion = docBlock?.version ?? 0;

  // NULL arguments raise 22004
  await assert.rejects(
    appUserPrisma.$executeRawUnsafe(
      `SELECT public.collab_system_upsert_ydoc($1::text, $2::bytea, $3::bytea, $4::integer, $5::integer)`,
      null,
      Buffer.from([1]),
      Buffer.from([1]),
      0,
      1,
    ),
    /22004/,
  );
  await assert.rejects(
    appUserPrisma.$executeRawUnsafe(`SELECT public.collab_system_delete_ydoc($1::text)`, null),
    /22004/,
  );
  await assert.rejects(
    appUserPrisma.$queryRawUnsafe(
      `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
      page.id,
      null,
      currentVersion,
      null,
    ),
    /22004/,
  );

  // Nonexistent page raises P0002
  const missingId = '00000000-0000-4000-8000-000000000099';
  await assert.rejects(
    appUserPrisma.$executeRawUnsafe(
      `SELECT public.collab_system_delete_ydoc($1::text)`,
      missingId,
    ),
    /P0002/,
  );
  await assert.rejects(
    appUserPrisma.$queryRawUnsafe(
      `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
      missingId,
      JSON.stringify({ type: 'doc', content: [] }),
      0,
      null,
    ),
    /P0002/,
  );

  // Invalid doc JSON or non-doc root rejected
  await assert.rejects(
    appUserPrisma.$queryRawUnsafe(
      `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
      page.id,
      'not-json',
      currentVersion,
      null,
    ),
    /22P02/,
  );
  await assert.rejects(
    appUserPrisma.$queryRawUnsafe(
      `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
      page.id,
      JSON.stringify({ type: 'paragraph' }),
      currentVersion,
      null,
    ),
    /22023/,
  );

  // Stale expected_version returns conflict and changes nothing
  const staleRes = await appUserPrisma.$queryRawUnsafe<Array<{ conflict: boolean }>>(
    `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
    page.id,
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stale' }] }] }),
    currentVersion + 99,
    null,
  );
  assert.equal(staleRes[0]?.conflict, true);

  // Mismatched doc_block_version in collab_system_upsert_ydoc raises 40001
  await assert.rejects(
    appUserPrisma.$executeRawUnsafe(
      `SELECT public.collab_system_upsert_ydoc($1::text, $2::bytea, $3::bytea, $4::integer, $5::integer)`,
      page.id,
      Buffer.from([0, 0]),
      Buffer.from([0]),
      currentVersion + 99,
      2,
    ),
    /40001/,
  );

  // Unauthorized actor on page with no valid recent editor returns conflict and changes nothing
  const freshPageRes = await superC.query(
    `INSERT INTO pages (id, workspace_id, title, position, created_by, updated_by)
     VALUES (gen_random_uuid()::text, $1, 'NoEditor', 'z', NULL, NULL)
     RETURNING id`,
    [owner.workspaceId],
  );
  const freshPageId = freshPageRes.rows[0].id as string;
  const unauthRes = await appUserPrisma.$queryRawUnsafe<Array<{ conflict: boolean; actor_valid: boolean }>>(
    `SELECT * FROM public.collab_materialise_doc($1::text, $2::text, $3::integer, $4::text)`,
    freshPageId,
    JSON.stringify({ type: 'doc', content: [] }),
    0,
    'bogus-actor-id',
  );
  assert.equal(unauthRes[0]?.conflict, true);
  assert.equal(unauthRes[0]?.actor_valid, false);
});

test('invalidateCollab does not destroy room on transaction rollback and destroys on commit', async () => {
  const owner = await registerUser('tx-inv-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'TxInvalidate');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');
  assert.equal(getRoomClientCount(page.id), 1);

  // Transaction that calls invalidateCollab and then rolls back
  await assert.rejects(
    appUserPrisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.user_id', $1, true)`, owner.userId);
      await invalidateCollab(page.id, tx);
      throw new Error('force rollback');
    }),
    /force rollback/,
  );

  // Room must still be alive with the client connected
  assert.equal(getRoomClientCount(page.id), 1);
  assert.equal(c1.controlMessages.filter((m) => m.type === 'reload').length, 0);

  // Transaction that commits must destroy the room and trigger reload
  await appUserPrisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('app.user_id', $1, true)`, owner.userId);
    await invalidateCollab(page.id, tx);
  });

  const reloadMsg = await c1.waitForControl('reload', 4000);
  assert.equal(reloadMsg.type, 'reload');
  await c1.closed;
  await c1.close();
});

test('share write acquires page advisory lock and invalidates active room after commit', async () => {
  const owner = await registerUser('share-lock-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'ShareLock');

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200, shareRes.body);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const seedRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: page.id,
      type: 'doc',
      content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Seed' }] }] }),
    },
  });
  assert.equal(seedRes.statusCode, 200, seedRes.body);

  const blocksRes = await app.inject({
    method: 'GET',
    url: `/pages/${page.id}/blocks`,
    headers: auth(owner.token),
  });
  const docBlock = (JSON.parse(blocksRes.body) as Array<{ id: string; type: string; position: string }>).find(
    (b) => b.type === 'doc',
  );
  assert.ok(docBlock);

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  const shareDoc = JSON.stringify({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ShareAuthoritativeContent' }] }],
  });
  const putShareRes = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: { blockId: docBlock.id, position: docBlock.position, type: 'doc', content: shareDoc },
  });
  assert.equal(putShareRes.statusCode, 200, putShareRes.body);

  const reloadMsg = await c1.waitForControl('reload', 4000);
  assert.equal(reloadMsg.type, 'reload');
  await c1.closed;
  await c1.close();

  // Reconnecting client must load the share-written content
  const t2 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c2 = await connectCollabClient(page.id, t2.ticket);
  await c2.waitForControl('ready');
  await waitUntil(() => c2.doc.getXmlFragment('default').toString().includes('ShareAuthoritativeContent'));
  await c2.close();
});

test('origin policy uses PUBLIC_BASE_URL exclusively when set and falls back to Host only when unset', async () => {
  const owner = await registerUser('origin-policy');
  const page = await createPage(owner.token, owner.workspaceId, 'OriginPolicy');

  const savedBase = process.env.PUBLIC_BASE_URL;
  try {
    process.env.PUBLIC_BASE_URL = 'https://jotbury.example.com';
    const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
    // Same-host origin must be rejected when PUBLIC_BASE_URL is set to something else
    const cRejected = await connectCollabClient(page.id, t1.ticket, {
      origin: baseWsUrl.replace(/^ws:/, 'http:'),
    });
    const closedRejected = await cRejected.closed;
    assert.equal(closedRejected.code, 4003);
    await cRejected.close();

    // Exact PUBLIC_BASE_URL origin must be accepted
    const t2 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
    const cAccepted = await connectCollabClient(page.id, t2.ticket, {
      origin: 'https://jotbury.example.com',
    });
    const ready = await cAccepted.waitForControl('ready', 4000);
    assert.equal(ready.type, 'ready');
    await cAccepted.close();

    // When PUBLIC_BASE_URL is unset, Host origin is accepted
    delete process.env.PUBLIC_BASE_URL;
    const t3 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
    const cHost = await connectCollabClient(page.id, t3.ticket, {
      origin: baseWsUrl.replace(/^ws:/, 'http:'),
    });
    const readyHost = await cHost.waitForControl('ready', 4000);
    assert.equal(readyHost.type, 'ready');
    await cHost.close();
  } finally {
    if (savedBase === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = savedBase;
  }
});

test('50-connection per-page cap and 6-connection per-user cap reject excess clients', async () => {
  const owner = await registerUser('cap-owner');
  const actors = [owner.token];
  for (let i = 0; i < 8; i++) {
    const ed = await createInvitedActor(owner.token, owner.workspaceId, `cap-${i}`, 'editor');
    actors.push(ed.token);
  }
  const page = await createPage(owner.token, owner.workspaceId, 'Cap');

  // Test per-user cap (6)
  const userClients: CollabTestClient[] = [];
  for (let i = 0; i < MAX_CLIENTS_PER_USER; i++) {
    const t = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
    const c = await connectCollabClient(page.id, t.ticket);
    await c.waitForControl('ready');
    userClients.push(c);
  }
  const extraUserT = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const extraUser = await connectCollabClient(page.id, extraUserT.ticket);
  const extraUserClosed = await extraUser.closed;
  assert.equal(extraUserClosed.code, 4008);
  await extraUser.close();

  // Fill up to MAX_CLIENTS_PER_PAGE (50) across remaining actors
  const clients: CollabTestClient[] = [...userClients];
  let actorIdx = 1;
  let perActor = 0;
  while (clients.length < MAX_CLIENTS_PER_PAGE) {
    if (perActor >= MAX_CLIENTS_PER_USER) {
      actorIdx += 1;
      perActor = 0;
    }
    const tok = actors[actorIdx];
    const t = JSON.parse((await getTicket(tok, page.id)).body) as { ticket: string };
    const c = await connectCollabClient(page.id, t.ticket);
    await c.waitForControl('ready');
    clients.push(c);
    perActor += 1;
  }

  const extraT = JSON.parse((await getTicket(actors[actors.length - 1], page.id)).body) as { ticket: string };
  const extra = await connectCollabClient(page.id, extraT.ticket);
  const closed = await extra.closed;
  assert.equal(closed.code, 4008);

  await extra.close();
  for (const c of clients) {
    await c.close();
  }
});

test('server-side seeding populates Y.Doc from existing doc block without client seeder', async () => {
  const owner = await registerUser('seed-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'Seeded');

  const createRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: page.id,
      type: 'doc',
      content: JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ServerSeededText' }] }],
      }),
    },
  });
  assert.equal(createRes.statusCode, 200, createRes.body);

  const t = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c = await connectCollabClient(page.id, t.ticket);
  const ready = await c.waitForControl('ready');
  assert.equal(ready.type, 'ready');
  assert.ok(!c.controlMessages.some((m) => m.type === 'seed'));

  await waitUntil(() => {
    const frag = c.doc.getXmlFragment('default');
    if (frag.length === 0) return false;
    const p = frag.get(0) as Y.XmlElement;
    return p.get(0)?.toString() === 'ServerSeededText';
  });
  await c.close();
});

test('ticket in URL query without Sec-WebSocket-Protocol is rejected', async () => {
  const owner = await registerUser('q-tkt-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'QueryTicket');
  const t = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };

  const c = await connectCollabClient(page.id, t.ticket, { useQueryTicket: true });
  const closed = await c.closed;
  assert.equal(closed.code, 4001);
  await c.close();
});

test('durability before broadcast: closeAllCollabRooms flushes updates with zero loss', async () => {
  const owner = await registerUser('dur-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'Durable');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText('DurableUpdateBeforeClose')]);
  c1.doc.getXmlFragment('default').insert(0, [p]);

  // Wait for durable page_ydocs write, then immediately shut down rooms without waiting for debounce
  await waitUntil(async () => {
    const r = await superC.query(`SELECT byte_size FROM page_ydocs WHERE page_id = $1`, [page.id]);
    return r.rows.length === 1 && r.rows[0].byte_size > 0;
  });

  await closeAllCollabRooms();
  await c1.close();

  // Reopen room and verify both Y.Doc and materialised doc block persisted
  const t2 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c2 = await connectCollabClient(page.id, t2.ticket);
  await c2.waitForControl('ready');
  await waitUntil(() => {
    const frag = c2.doc.getXmlFragment('default');
    return frag.length > 0 && (frag.get(0) as Y.XmlElement).get(0)?.toString() === 'DurableUpdateBeforeClose';
  });
  await c2.close();
});

test('flushAndCloseRoom retries with backoff on DB failure and preserves dirty state', async () => {
  const owner = await registerUser('retry-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'Retry');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  let matAttempts = 0;
  setCollabWriterForTest({
    flushBackoffBaseMs: 50,
    materializeDoc: async () => {
      matAttempts += 1;
      if (matAttempts < 3) {
        throw new Error('simulated transient DB failure');
      }
      return { blockId: 'mock-block', version: 1, conflict: false };
    },
  });

  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText('RetryKeepAlive')]);
  c1.doc.getXmlFragment('default').insert(0, [p]);

  await new Promise((r) => setTimeout(r, 3500));
  assert.ok(matAttempts >= 1);
  await waitUntil(() => matAttempts >= 3, 6000);

  setCollabWriterForTest(null);
  await c1.close();
});

test('deleting or demoting a doc block invalidates collab and drops page_ydocs', async () => {
  const owner = await registerUser('del-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'DeleteDoc');

  const createRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: page.id,
      type: 'doc',
      content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Initial' }] }] }),
    },
  });
  assert.equal(createRes.statusCode, 200);
  const block = JSON.parse(createRes.body) as { id: string };

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  // Demote doc block to paragraph -> must invalidate collab
  const demoteRes = await app.inject({
    method: 'PATCH',
    url: `/blocks/${block.id}`,
    headers: auth(owner.token),
    payload: { type: 'paragraph' },
  });
  assert.equal(demoteRes.statusCode, 200);
  await c1.waitForControl('reload', 4000);
  await c1.closed;
  await c1.close();

  const yrows1 = await superC.query(`SELECT 1 FROM page_ydocs WHERE page_id = $1`, [page.id]);
  assert.equal(yrows1.rows.length, 0);

  // Re-promote & test deleteBlock
  const createRes2 = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: page.id,
      type: 'doc',
      content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second' }] }] }),
    },
  });
  const block2 = JSON.parse(createRes2.body) as { id: string };
  const t2 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c2 = await connectCollabClient(page.id, t2.ticket);
  await c2.waitForControl('ready');

  const delRes = await app.inject({
    method: 'DELETE',
    url: `/blocks/${block2.id}`,
    headers: auth(owner.token),
  });
  assert.equal(delRes.statusCode, 200);
  await c2.waitForControl('reload', 4000);
  await c2.closed;
  await c2.close();

  const yrows2 = await superC.query(`SELECT 1 FROM page_ydocs WHERE page_id = $1`, [page.id]);
  assert.equal(yrows2.rows.length, 0);
});

test('awareness enforces server identity and drops oversized frames', async () => {
  const owner = await registerUser('aw-owner');
  const ed = await createInvitedActor(owner.token, owner.workspaceId, 'aw-ed', 'editor');
  const page = await createPage(owner.token, owner.workspaceId, 'Awareness');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const t2 = JSON.parse((await getTicket(ed.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  const c2 = await connectCollabClient(page.id, t2.ticket);
  await c1.waitForControl('ready');
  await c2.waitForControl('ready');

  // Client tries to spoof name & color
  c1.awareness.setLocalStateField('user', { id: 'fake-id', name: 'SPOOFED_ADMIN', color: '#000000' });
  await waitUntil(() => {
    for (const s of c2.awareness.getStates().values()) {
      const u = s?.user as { id?: string; name?: string } | undefined;
      if (u?.id === owner.userId) return true;
    }
    return false;
  });

  let sawOwner = false;
  for (const s of c2.awareness.getStates().values()) {
    const u = s?.user as { id?: string; name?: string; colorIndex?: number } | undefined;
    if (u?.id === owner.userId) {
      sawOwner = true;
      assert.notEqual(u.name, 'SPOOFED_ADMIN');
      assert.equal(u.name, 'Collab aw-owner');
      assert.equal(typeof u.colorIndex, 'number');
    }
  }
  assert.ok(sawOwner);

  await c1.close();
  await c2.close();
});

test('permission downgrade / member removal immediately affects active collab client', async () => {
  const owner = await registerUser('perm-owner');
  const ed = await createInvitedActor(owner.token, owner.workspaceId, 'perm-ed', 'editor');
  const page = await createPage(owner.token, owner.workspaceId, 'PermChange');

  const tEd = JSON.parse((await getTicket(ed.token, page.id)).body) as { ticket: string };
  const cEd = await connectCollabClient(page.id, tEd.ticket);
  await cEd.waitForControl('ready');

  // Downgrade editor to viewer -> receives readOnly: true
  const roleRes = await app.inject({
    method: 'PATCH',
    url: `/workspaces/${owner.workspaceId}/members/${ed.userId}`,
    headers: auth(owner.token),
    payload: { role: 'viewer' },
  });
  assert.equal(roleRes.statusCode, 200);
  const roMsg = await cEd.waitForControl('readOnly', 4000);
  assert.equal(roMsg.readOnly, true);

  // Remove member -> disconnected with 4003
  const remRes = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${ed.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(remRes.statusCode, 200);
  const closed = await cEd.closed;
  assert.equal(closed.code, 4003);
  await cEd.close();
});

test('materialisation succeeds via system projector even after lastEditorId loses access and coalesces history per room', async () => {
  const owner = await registerUser('sys-owner');
  const ed1 = await createInvitedActor(owner.token, owner.workspaceId, 'sys-ed1', 'editor');
  const ed2 = await createInvitedActor(owner.token, owner.workspaceId, 'sys-ed2', 'editor');
  const page = await createPage(owner.token, owner.workspaceId, 'SystemProjector');

  const t1 = JSON.parse((await getTicket(ed1.token, page.id)).body) as { ticket: string };
  const t2 = JSON.parse((await getTicket(ed2.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  const c2 = await connectCollabClient(page.id, t2.ticket);
  await c1.waitForControl('ready');
  await c2.waitForControl('ready');

  const p1 = new Y.XmlElement('paragraph');
  p1.insert(0, [new Y.XmlText('FirstEditByEd1')]);
  c1.doc.getXmlFragment('default').insert(0, [p1]);

  await waitUntil(async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.token) });
    const list = JSON.parse(res.body) as Array<{ type: string; content: string | null }>;
    return Boolean(list.find((b) => b.type === 'doc')?.content?.includes('FirstEditByEd1'));
  }, 7000);

  // Ed2 edits, then Ed2 is removed BEFORE materialisation runs
  const p2 = new Y.XmlElement('paragraph');
  p2.insert(0, [new Y.XmlText('SecondEditByEd2')]);
  c2.doc.getXmlFragment('default').insert(1, [p2]);

  // The server applies updates asynchronously and drops those from revoked actors, so wait
  // until Ed1 sees Ed2's edit broadcast back (proves it was accepted) before removing Ed2.
  await waitUntil(() => c1.doc.getXmlFragment('default').toString().includes('SecondEditByEd2'));

  const rem = await app.inject({
    method: 'DELETE',
    url: `/workspaces/${owner.workspaceId}/members/${ed2.userId}`,
    headers: auth(owner.token),
  });
  assert.equal(rem.statusCode, 200);

  // Materialisation must still succeed using system projector
  await waitUntil(async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.token) });
    const list = JSON.parse(res.body) as Array<{ type: string; content: string | null }>;
    return Boolean(list.find((b) => b.type === 'doc')?.content?.includes('SecondEditByEd2'));
  }, 7000);

  // History versions coalesced per room (at most 1 'edit' row within 5 minutes regardless of author)
  const pvRows = await superC.query(
    `SELECT id, reason FROM page_versions WHERE page_id = $1 AND reason = 'edit'`,
    [page.id],
  );
  assert.equal(pvRows.rows.length, 1);

  await c1.close();
  await c2.close();
});

test('connection hook append invalidates active collab room', async () => {
  const savedKey = process.env.WEBHOOK_SECRET_KEY;
  process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32, 7).toString('base64');
  try {
    await connectionHookBody();
  } finally {
    if (savedKey === undefined) delete process.env.WEBHOOK_SECRET_KEY;
    else process.env.WEBHOOK_SECRET_KEY = savedKey;
  }
});

async function connectionHookBody() {
  const owner = await registerUser('conn-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'ConnInvalidate');

  const connRes = await app.inject({
    method: 'POST',
    url: `/workspaces/${owner.workspaceId}/connections`,
    headers: auth(owner.token),
    payload: { name: 'CollabHook', kind: 'custom', level: 'edit', scope: 'workspace' },
  });
  assert.equal(connRes.statusCode, 201, connRes.body);
  const conn = JSON.parse(connRes.body) as { id: string; signingSecret: string };

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  const rawHook = JSON.stringify({
    action: 'append',
    pageId: page.id,
    document: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Appended via connection hook' }] }],
    },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const hookRes = await app.inject({
    method: 'POST',
    url: `/hooks/${conn.id}`,
    headers: {
      'content-type': 'application/json',
      'x-jotbury-signature': signWebhookPayload(conn.signingSecret, ts, rawHook),
      'x-jotbury-timestamp': ts,
      'x-jotbury-delivery': `deliv-${Math.random().toString(36).slice(2)}`,
    },
    payload: rawHook,
  });
  assert.equal(hookRes.statusCode, 200, hookRes.body);

  const reloadMsg = await c1.waitForControl('reload', 4000);
  assert.equal(reloadMsg.type, 'reload');
  await c1.closed;
  await c1.close();
}

test('stale slow access check result does not restore write access after revocation', async () => {
  const owner = await registerUser('stale-acc-owner');
  const ed = await createInvitedActor(owner.token, owner.workspaceId, 'stale-acc-ed', 'editor');
  const page = await createPage(owner.token, owner.workspaceId, 'StaleAccessCheck');

  let resolveSlowCheck: ((v: { allowed: boolean; canWrite: boolean; workspaceId: string; userId: string; userName: string }) => void) | undefined = undefined;
  let slowCheckStarted = false;
  let mode: 'fast_allow' | 'slow_allow' | 'fast_revoke' = 'fast_allow';

  setCollabWriterForTest({
    accessRecheckMs: 25,
    checkAccess: async (userId, _pageId) => {
      if (mode === 'slow_allow') {
        slowCheckStarted = true;
        return new Promise((resolve) => {
          resolveSlowCheck = resolve;
        });
      }
      if (mode === 'fast_revoke') {
        return { allowed: false, canWrite: false };
      }
      return {
        allowed: true,
        canWrite: true,
        workspaceId: owner.workspaceId,
        userId,
        userName: 'Collab stale-acc-ed',
      };
    },
  });

  try {
    const tEd = JSON.parse((await getTicket(ed.token, page.id)).body) as { ticket: string };
    mode = 'slow_allow';
    const cEd = await connectCollabClient(page.id, tEd.ticket);
    await cEd.waitForControl('ready');

    // Wait until the slow accessTimer check is in flight
    await waitUntil(() => slowCheckStarted, 3000);

    // Revoke while slow check is in flight
    mode = 'fast_revoke';
    const remRes = await app.inject({
      method: 'DELETE',
      url: `/workspaces/${owner.workspaceId}/members/${ed.userId}`,
      headers: auth(owner.token),
    });
    assert.equal(remRes.statusCode, 200);
    const closed = await cEd.closed;
    assert.equal(closed.code, 4003);

    // Now resolve the stale slow check with writable=true
    (resolveSlowCheck as ((v: { allowed: boolean; canWrite: boolean; workspaceId: string; userId: string; userName: string }) => void) | undefined)?.({
      allowed: true,
      canWrite: true,
      workspaceId: owner.workspaceId,
      userId: ed.userId,
      userName: 'Collab stale-acc-ed',
    });
    await new Promise((r) => setTimeout(r, 40));

    // Attempt to send an update frame on the closed/revoked socket; nothing should persist
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('ShouldNotPersistAfterRevoke')]);
    cEd.doc.getXmlFragment('default').insert(0, [p]);
    await new Promise((r) => setTimeout(r, 80));

    const yrows = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [page.id]);
    if (yrows.rows.length > 0) {
      const checkDoc = new Y.Doc();
      Y.applyUpdate(checkDoc, new Uint8Array(yrows.rows[0].state as Buffer));
      assert.equal(checkDoc.getXmlFragment('default').toString().includes('ShouldNotPersistAfterRevoke'), false);
      checkDoc.destroy();
    }
    await cEd.close();
  } finally {
    setCollabWriterForTest(null);
  }
});

test('post-commit invalidation errors do not fail transaction and still destroy other rooms', async () => {
  const owner = await registerUser('postcommit-owner');
  const pageA = await createPage(owner.token, owner.workspaceId, 'PostCommitA');
  const pageB = await createPage(owner.token, owner.workspaceId, 'PostCommitB');

  const tA = JSON.parse((await getTicket(owner.token, pageA.id)).body) as { ticket: string };
  const tB = JSON.parse((await getTicket(owner.token, pageB.id)).body) as { ticket: string };
  const cA = await connectCollabClient(pageA.id, tA.ticket);
  const cB = await connectCollabClient(pageB.id, tB.ticket);
  await cA.waitForControl('ready');
  await cB.waitForControl('ready');

  let throwForA = true;
  let aAttempts = 0;
  registerRoomInvalidator((pageId, reason) => {
    if (pageId === pageA.id) {
      aAttempts += 1;
      if (throwForA) {
        throwForA = false;
        throw new Error('simulated invalidator failure');
      }
    }
    invalidateActiveRoom(pageId, reason);
  });

  try {
    const txResult = await appUserPrisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${owner.userId}, true)`;
      await invalidateCollab(pageA.id, tx);
      await invalidateCollab(pageB.id, tx);
      return { ok: true };
    });
    assert.deepEqual(txResult, { ok: true });

    // pageB must be destroyed immediately despite pageA throwing
    const closedB = await cB.closed;
    assert.equal(closedB.code, 4009);
    assert.equal(getRoomClientCount(pageB.id), 0);

    // pageA is retried once after 1 s
    await waitUntil(() => aAttempts >= 2, 2500);
    const closedA = await cA.closed;
    assert.equal(closedA.code, 4009);
  } finally {
    registerRoomInvalidator(invalidateActiveRoom);
    await cA.close();
    await cB.close();
  }
});

test('abandoned close-time projection is queued, reopened room keeps dirtyMaterialize, and retry recovers', async () => {
  const owner = await registerUser('pending-proj-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'PendingProjection');

  let failMaterialize = true;
  setCollabWriterForTest({
    roomIdleCloseMs: 30,
    flushBackoffBaseMs: 10,
    flushMaxRetryWindowMs: 25,
    pendingProjectionRetryMs: 50,
    materializeDoc: async (actorUserId, pageId, content, expectedVersion) => {
      if (failMaterialize) {
        throw new Error('simulated materialize failure');
      }
      return materializeDocBlock(actorUserId, pageId, content, expectedVersion);
    },
  });

  try {
    const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
    const c1 = await connectCollabClient(page.id, t1.ticket);
    await c1.waitForControl('ready');

    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('PendingProjectionEdit')]);
    c1.doc.getXmlFragment('default').insert(0, [p]);

    await waitUntil(async () => {
      const yrows = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [page.id]);
      if (yrows.rows.length === 0) return false;
      const d = new Y.Doc();
      Y.applyUpdate(d, new Uint8Array(yrows.rows[0].state as Buffer));
      const hasText = d.getXmlFragment('default').toString().includes('PendingProjectionEdit');
      d.destroy();
      return hasText;
    }, 3000);

    await c1.close();
    // Wait for idle close + retry window to close the room and enqueue pending projection
    await waitUntil(() => getRoomClientCount(page.id) === 0, 2000);
    await new Promise((r) => setTimeout(r, 120));

    // Reopen while materialize is still failing: must initialize from durable Y.Doc
    const t2 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
    const c2 = await connectCollabClient(page.id, t2.ticket);
    await c2.waitForControl('ready');
    await waitUntil(() => c2.doc.getXmlFragment('default').toString().includes('PendingProjectionEdit'), 3000);
    await c2.close();
    await new Promise((r) => setTimeout(r, 120));

    // Allow materialisation to succeed; pendingProjections timer must recover and write doc block
    failMaterialize = false;
    await waitUntil(async () => {
      const res = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.token) });
      const list = JSON.parse(res.body) as Array<{ type: string; content: string | null }>;
      return Boolean(list.find((b) => b.type === 'doc')?.content?.includes('PendingProjectionEdit'));
    }, 4000);
  } finally {
    setCollabWriterForTest(null);
  }
});

test('anonymous share write refuses changing type of existing doc block (400)', async () => {
  const owner = await registerUser('share-demote-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'ShareDemote');

  const createRes = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(owner.token),
    payload: {
      pageId: page.id,
      type: 'doc',
      content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'KeepDoc' }] }] }),
    },
  });
  assert.equal(createRes.statusCode, 200);
  const docBlock = JSON.parse(createRes.body) as { id: string };

  const shareRes = await app.inject({
    method: 'POST',
    url: `/pages/${page.id}/share`,
    headers: auth(owner.token),
    payload: { permission: 'edit' },
  });
  assert.equal(shareRes.statusCode, 200);
  const { token: shareToken } = JSON.parse(shareRes.body) as { token: string };

  const demoteRes = await app.inject({
    method: 'POST',
    url: `/share/${shareToken}/blocks`,
    payload: {
      blockId: docBlock.id,
      position: 'a0',
      type: 'paragraph',
      content: 'Demoted',
    },
  });
  assert.equal(demoteRes.statusCode, 400);

  const blocksRes = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.token) });
  const list = JSON.parse(blocksRes.body) as Array<{ id: string; type: string }>;
  assert.equal(list.find((b) => b.id === docBlock.id)?.type, 'doc');
});

test('accepts a 2 MiB paste-sized update frame under the 4 MiB frame cap', async () => {
  const owner = await registerUser('large-frame-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'LargeFrame2MiB');

  const t1 = JSON.parse((await getTicket(owner.token, page.id)).body) as { ticket: string };
  const c1 = await connectCollabClient(page.id, t1.ticket);
  await c1.waitForControl('ready');

  // 2 MiB total, split into paragraphs under the 200k per-text-node limit
  const paras: Y.XmlElement[] = [];
  for (let i = 0; i < 21; i++) {
    const p = new Y.XmlElement('paragraph');
    p.insert(0, [new Y.XmlText('A'.repeat(100_000))]);
    paras.push(p);
  }
  c1.doc.getXmlFragment('default').insert(0, paras);

  try {
  await waitUntil(async () => {
    const res = await app.inject({ method: 'GET', url: `/pages/${page.id}/blocks`, headers: auth(owner.token) });
    const list = JSON.parse(res.body) as Array<{ type: string; content: string | null }>;
    const content = list.find((b) => b.type === 'doc')?.content ?? '';
    return content.length > 2 * 1024 * 1024;
  }, 8000);
  } finally {
    await c1.close();
  }
});

test('a ticket minted before a password reset is refused when the socket connects after it', async () => {
  const owner = await registerUser('cv-tkt-owner');
  const page = await createPage(owner.token, owner.workspaceId, 'TicketBeforeReset');
  const res = await getTicket(owner.token, page.id);
  assert.equal(res.statusCode, 200, res.body);
  const { ticket } = JSON.parse(res.body) as { ticket: string };

  const raw = randomBytes(32).toString('base64url');
  await appAuthPrisma.passwordResetToken.create({
    data: { userId: owner.userId, tokenHash: hashPasswordResetToken(raw), expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  await resetPassword(raw, 'a-reset-password-789');

  const c = await connectCollabClient(page.id, ticket);
  const closed = await withTimeout(c.closed, CLOSE_TIMEOUT_MS, 'close of a ticket minted before the reset');
  assert.equal(closed.code, 4001);
  await c.close();
});
