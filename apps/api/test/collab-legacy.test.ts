import { test as nodeTest, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { clearCollabTicketState } from '../src/collab/tickets.ts';
import { closeAllCollabRooms, getRoomClientCount, MSG_SYNC, setCollabWriterForTest } from '../src/collab/rooms.ts';
import { docJsonToYDoc } from '../src/collab/seed.ts';
import { validateYDoc, yXmlFragmentToDocJson } from '../src/collab/validate.ts';
import type { DocNode } from '../src/blocks/doc-edit.ts';
import { materializeDocBlock } from '../src/blocks/service.ts';
import { callout, doc as page, inOrder, p, toggle, ul } from './helpers/callout-shapes.ts';
import { loadEditorSchema } from './helpers/editor-schema.ts';
import { ensureRls } from './helpers/rls.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

// Pages stored before the 12ea28a sanitiser change (code language aliases, collapsible H4, 4+ columns) must open in a
// collab room with all their content, normalised as the sanitiser writes it now, and stay editable: from the doc block
// JSON (seeding) and from a stored Y state. Content that cannot be made valid opens read-only and is never overwritten.

// Before the first test: with --test-force-exit the run ends when the tests known so far have ended.
const editor = await loadEditorSchema();

const test = (name: string, fn: () => unknown | Promise<unknown>) => nodeTest(name, { timeout: 60_000 }, fn as never);

// Same superuser convention as the other database tests: DATABASE_URL when the runner provides one (the staging box does, with
// its password), otherwise the local socket as the current OS user (the Mac gate runs with no DATABASE_URL).
const SUPER_CFG: pg.ConnectionConfig = {
  connectionString:
    process.env.DATABASE_URL ??
  `postgresql://${encodeURIComponent(process.env.USER || 'postgres')}@/notion_test?host=${encodeURIComponent('/tmp')}`,
};

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;
let baseWsUrl: string;
const sockets = new Set<WebSocket>();

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function registerUser(label: string) {
  const email = `legacy-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const ws = await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) });
  return { userId: body.user.id, token: body.accessToken, workspaceId: (JSON.parse(ws.body) as Array<{ id: string }>)[0].id };
}

async function addMember(ownerToken: string, workspaceId: string, role: 'editor' | 'viewer') {
  const email = `legacy-ed-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Ed' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const inv = await app.inject({ method: 'POST', url: `/workspaces/${workspaceId}/invites`, headers: auth(ownerToken), payload: { email, role } });
  assert.equal(inv.statusCode, 200, inv.body);
  const token = await mailedInviteToken(inv);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(body.accessToken), payload: { token } });
  assert.equal(acc.statusCode, 200, acc.body);
  return { userId: body.user.id, token: body.accessToken };
}

async function createPageWithDocBlock(token: string, workspaceId: string, title: string) {
  const res = await app.inject({ method: 'POST', url: '/pages', headers: auth(token), payload: { workspaceId, title } });
  assert.equal(res.statusCode, 200, res.body);
  const page = JSON.parse(res.body) as { id: string };
  const blk = await app.inject({
    method: 'POST',
    url: '/blocks',
    headers: auth(token),
    payload: { pageId: page.id, type: 'doc', content: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'placeholder' }] }] }) },
  });
  assert.equal(blk.statusCode, 200, blk.body);
  return page.id;
}

/** Write content straight into the doc block, as a page stored under the old sanitiser rules would hold it. */
async function plantDocBlock(pageId: string, content: string): Promise<number> {
  const r = await superC.query(`UPDATE blocks SET content = $2 WHERE page_id = $1 AND type = 'doc' RETURNING version`, [pageId, content]);
  return r.rows[0].version as number;
}

async function plantYState(pageId: string, version: number, doc: Y.Doc): Promise<Uint8Array> {
  const state = Y.encodeStateAsUpdate(doc);
  await superC.query(
    `INSERT INTO page_ydocs (page_id, state, state_vector, doc_block_version, byte_size) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state, state_vector = EXCLUDED.state_vector,
       doc_block_version = EXCLUDED.doc_block_version, byte_size = EXCLUDED.byte_size`,
    [pageId, Buffer.from(state), Buffer.from(Y.encodeStateVector(doc)), version, state.byteLength],
  );
  return state;
}

async function docBlockContent(pageId: string): Promise<string> {
  const r = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId]);
  return r.rows[0].content as string;
}

async function storedYState(pageId: string): Promise<Buffer | null> {
  const r = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [pageId]);
  return r.rows.length > 0 ? (r.rows[0].state as Buffer) : null;
}

interface Client {
  ws: WebSocket;
  doc: Y.Doc;
  control: Array<Record<string, unknown>>;
  closed: Promise<number>;
  waitFor: (type: string) => Promise<Record<string, unknown>>;
}

async function connect(pageId: string, token: string, initialState?: Uint8Array): Promise<Client> {
  const t = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(token), payload: { pageId } });
  assert.equal(t.statusCode, 200, t.body);
  const { ticket } = JSON.parse(t.body) as { ticket: string };
  const doc = new Y.Doc();
  if (initialState) Y.applyUpdate(doc, initialState, 'remote');
  const control: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(`${baseWsUrl}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
    headers: { origin: baseWsUrl.replace(/^ws:/, 'http:') },
  });
  ws.binaryType = 'arraybuffer';
  sockets.add(ws);
  const send = (d: Uint8Array) => ws.readyState === WebSocket.OPEN && ws.send(d);
  doc.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    syncProtocol.writeUpdate(e, u);
    send(encoding.toUint8Array(e));
  });
  ws.on('message', (raw: ArrayBuffer | Buffer, isBinary: boolean) => {
    if (!isBinary) {
      control.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      return;
    }
    const dec = decoding.createDecoder(new Uint8Array(raw as ArrayBuffer));
    if (decoding.readVarUint(dec) !== MSG_SYNC) return;
    const e = encoding.createEncoder();
    encoding.writeVarUint(e, MSG_SYNC);
    syncProtocol.readSyncMessage(dec, e, doc, 'remote');
    if (encoding.length(e) > 1) send(encoding.toUint8Array(e));
  });
  const closed = new Promise<number>((res) => ws.on('close', (code: number) => res(code)));
  await new Promise<void>((res, rej) => {
    ws.on('open', () => {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MSG_SYNC);
      syncProtocol.writeSyncStep1(e, doc);
      send(encoding.toUint8Array(e));
      res();
    });
    ws.on('error', rej);
  });
  const waitFor = async (type: string) => {
    await waitUntil(() => control.some((m) => m.type === type), 5000);
    return control.find((m) => m.type === type) as Record<string, unknown>;
  };
  return { ws, doc, control, closed, waitFor };
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

const docJson = (doc: Y.Doc) => yXmlFragmentToDocJson(doc.getXmlFragment('default')).doc as Record<string, unknown>;

function appendParagraph(doc: Y.Doc, text: string): void {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  const f = doc.getXmlFragment('default');
  f.insert(f.length, [p]);
}

const para = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });

interface Fixture {
  legacy: Record<string, unknown>;
  texts: string[];
  /** Checks the room's document is in the sanitiser's current form. */
  normalised: (doc: Record<string, unknown>) => void;
  /** Set when the validator takes the legacy form itself, so a stored Y state opens unchanged; checks that. */
  opensAsIs?: (doc: Record<string, unknown>) => void;
}

const FIXTURES: Record<string, Fixture> = {
  codeTs: {
    legacy: {
      type: 'doc',
      content: [
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'LegacyTsCode' }] },
        para('LegacyTsAfter'),
      ],
    },
    texts: ['LegacyTsCode', 'LegacyTsAfter'],
    normalised: (d) => assert.deepEqual((d.content as Array<{ attrs: unknown }>)[0].attrs, { language: 'typescript' }),
    // An alias is another spelling of a stored id (collab/validate.ts), so a live document may hold it; the page never does.
    opensAsIs: (d) => assert.deepEqual((d.content as Array<{ attrs: unknown }>)[0].attrs, { language: 'ts' }),
  },
  codeCobol: {
    legacy: {
      type: 'doc',
      content: [{ type: 'codeBlock', attrs: { language: 'cobol-x' }, content: [{ type: 'text', text: 'LegacyCobolLine' }] }],
    },
    texts: ['LegacyCobolLine'],
    normalised: (d) => {
      const attrs = (d.content as Array<{ attrs?: { language?: unknown } }>)[0].attrs;
      assert.equal(attrs?.language ?? null, null);
    },
    // A plain name that is not listed counts as no language, which is what the page stores.
    opensAsIs: (d) => assert.deepEqual((d.content as Array<{ attrs: unknown }>)[0].attrs, { language: 'cobol-x' }),
  },
  h4Collapsible: {
    legacy: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 4, collapsible: true }, content: [{ type: 'text', text: 'LegacyH4Heading' }] },
        para('LegacyH4Body'),
      ],
    },
    texts: ['LegacyH4Heading', 'LegacyH4Body'],
    normalised: (d) => assert.deepEqual((d.content as Array<{ attrs: unknown }>)[0].attrs, { level: 4, collapsible: false }),
  },
};

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  await superC.query(fs.readFileSync(new URL('../prisma/migrations/20261121030000_page_ydocs/migration.sql', import.meta.url), 'utf8'));
  await ensureRls(superC);
  app = buildApp();
  baseWsUrl = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/^http:/, 'ws:');
});

// These tests are about what is saved, not when: the room writes an edit to the page after 0.1 s, not 3 s.
const SAVE_SOON = { materializeDebounceMs: 100 };

beforeEach(async () => {
  setCollabWriterForTest(SAVE_SOON);
  await closeAllCollabRooms();
  clearCollabTicketState();
});

afterEach(() => {
  for (const ws of sockets) {
    try {
      ws.terminate();
    } catch {
      /* gone */
    }
  }
  sockets.clear();
});

after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await superC?.end();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

for (const [name, fx] of Object.entries(FIXTURES)) {
  for (const via of ['doc block', 'stored Y state'] as const) {
    test(`legacy ${name} via ${via}: opens with all content normalised, an edit is accepted and persisted, no poison`, async () => {
      const owner = await registerUser(`${name}-owner`);
      const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, `Legacy ${name}`);
      const version = await plantDocBlock(pageId, JSON.stringify(fx.legacy));
      let oldState: Uint8Array | undefined;
      const live = (via === 'stored Y state' && fx.opensAsIs) || fx.normalised;
      if (via === 'stored Y state') {
        const legacyY = docJsonToYDoc(fx.legacy);
        assert.equal(validateYDoc(legacyY).valid, fx.opensAsIs !== undefined, 'fixture is a real legacy form');
        oldState = await plantYState(pageId, version, legacyY);
      }

      const c1 = await connect(pageId, owner.token);
      const ready = await c1.waitFor('ready');
      assert.equal(ready.readOnly, false);
      await waitUntil(() => fx.texts.every((t) => JSON.stringify(docJson(c1.doc)).includes(t)));
      live(docJson(c1.doc));
      assert.equal(validateYDoc(c1.doc).valid, true);

      if (oldState) {
        // A client that still holds the OLD stored state (e.g. reconnecting after the deploy) merges without duplicates.
        const old = await connect(pageId, owner.token, oldState);
        await old.waitFor('ready');
        await new Promise((r) => setTimeout(r, 300));
        for (const doc of [c1.doc, old.doc]) {
          const text = JSON.stringify(docJson(doc));
          for (const t of fx.texts) assert.equal(text.split(t).length - 1, 1, `${t} once`);
          live(docJson(doc));
        }
        old.ws.close();
        await old.closed;
      }

      const marker = `EditAfterLegacy${name}${via === 'doc block' ? 'Block' : 'Y'}`;
      appendParagraph(c1.doc, marker);
      await waitUntil(async () => (await docBlockContent(pageId)).includes(marker), 9000);

      const stored = await docBlockContent(pageId);
      for (const t of fx.texts) assert.ok(stored.includes(t), `stored page keeps ${t}`);
      fx.normalised(JSON.parse(stored) as Record<string, unknown>);
      const y = await storedYState(pageId);
      assert.ok(y);
      const reloaded = new Y.Doc();
      Y.applyUpdate(reloaded, new Uint8Array(y));
      assert.equal(validateYDoc(reloaded).valid, true);
      assert.ok(JSON.stringify(docJson(reloaded)).includes(marker));

      assert.equal(c1.control.some((m) => m.type === 'reload' || m.type === 'error'), false, 'no reload, no error');
      assert.equal(c1.ws.readyState, WebSocket.OPEN, 'not poisoned');
      const again = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(owner.token), payload: { pageId } });
      assert.equal(again.statusCode, 200, 'not banned');
      c1.ws.close();
      await c1.closed;
    });
  }
}

// 4 and 5 column layouts are valid stored forms (review finding 6): never folded, so an offline edit in column 5 survives.
const FIVE_COLUMNS = {
  type: 'doc',
  content: [
    { type: 'columnList', content: [1, 2, 3, 4, 5].map((i) => ({ type: 'column', content: [para(`LegacyCol${i}`)] })) },
    ...(FIXTURES.codeCobol.legacy.content as unknown[]),
  ],
};

function assertFiveColumns(d: Record<string, unknown>): void {
  const list = (d.content as Array<{ type: string; content: unknown[] }>)[0];
  assert.equal(list.type, 'columnList');
  assert.equal(list.content.length, 5);
  list.content.forEach((col, i) => assert.ok(JSON.stringify(col).includes(`LegacyCol${i + 1}`), `column ${i + 1} keeps its own text`));
}

for (const via of ['doc block', 'stored Y state'] as const) {
  test(`5 columns via ${via}: opens unchanged, an offline edit in column 5 merges and persists`, async () => {
    const owner = await registerUser('cols5-owner');
    const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Five columns');
    const version = await plantDocBlock(pageId, JSON.stringify(FIVE_COLUMNS));
    // The offline client: it holds the stored Y state and typed into column 5 before reconnecting.
    const offlineDoc = docJsonToYDoc(FIVE_COLUMNS);
    if (via === 'stored Y state') await plantYState(pageId, version, offlineDoc);

    const c1 = await connect(pageId, owner.token);
    assert.equal((await c1.waitFor('ready')).readOnly, false);
    await waitUntil(() => JSON.stringify(docJson(c1.doc)).includes('LegacyCol5'));
    assertFiveColumns(docJson(c1.doc));
    const { normalised, opensAsIs } = FIXTURES.codeCobol;
    (via === 'stored Y state' ? opensAsIs! : normalised)({ content: (docJson(c1.doc).content as unknown[]).slice(1) });

    if (via === 'stored Y state') {
      const col5 = (offlineDoc.getXmlFragment('default').get(0) as Y.XmlElement).get(4) as Y.XmlElement;
      ((col5.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'OfflineEdit ');
      const offline = await connect(pageId, owner.token, Y.encodeStateAsUpdate(offlineDoc));
      await offline.waitFor('ready');
      await waitUntil(() => JSON.stringify(docJson(c1.doc)).includes('OfflineEdit LegacyCol5'));
      assert.deepEqual(docJson(offline.doc), docJson(c1.doc));
      offline.ws.close();
      await offline.closed;
    } else {
      appendParagraph(c1.doc, 'OfflineEdit LegacyCol5 block path');
    }
    await waitUntil(async () => (await docBlockContent(pageId)).includes('OfflineEdit LegacyCol5'), 9000);
    const stored = JSON.parse(await docBlockContent(pageId)) as Record<string, unknown>;
    assertFiveColumns(stored);
    assert.equal(c1.control.some((m) => m.type === 'reload' || m.type === 'error'), false);
    c1.ws.close();
    await c1.closed;
  });
}

// A page whose callout has blocks inside (blocks/callout-lines.ts) and that only viewers have opened live: their editors
// left the callout out, and the toggle that holds nothing else, but nobody could send that, so the stored state has them.
const OLD_CALLOUTS = page(p('above'), callout(p('one'), ul('two'), p('three')), toggle(callout(p('four'))), p('below'));
const NEW_CALLOUTS = page(p('above'), callout('one'), ul('two'), p('three'), toggle(callout('four')), p('below'));

async function oldCallouts(ownerToken: string, workspaceId: string): Promise<{ pageId: string; state: Uint8Array }> {
  const pageId = await createPageWithDocBlock(ownerToken, workspaceId, 'Old callouts');
  const version = await plantDocBlock(pageId, JSON.stringify(OLD_CALLOUTS));
  await superC.query('UPDATE page_versions SET content = $2 WHERE page_id = $1', [pageId, JSON.stringify(OLD_CALLOUTS)]);
  return { pageId, state: await plantYState(pageId, version, docJsonToYDoc(OLD_CALLOUTS)) };
}
const versions = async (pageId: string) =>
  (await superC.query('SELECT id, content FROM page_versions WHERE page_id = $1 ORDER BY created_at', [pageId])).rows as Array<{ id: string; content: DocNode }>;
const shows = (client: Client, expected: DocNode) =>
  waitUntil(() => {
    const { valid, sanitizedJson } = validateYDoc(client.doc);
    return valid && sanitizedJson === JSON.stringify(expected);
  }).catch(() => assert.deepEqual(docJson(client.doc), expected));

test('a stored live state with blocks in a callout: opened by several people at the same moment, the words stand there once', async () => {
  const owner = await registerUser('callout-owner');
  const viewer = await addMember(owner.token, owner.workspaceId, 'viewer');
  const { pageId, state } = await oldCallouts(owner.token, owner.workspaceId);
  const before = { block: await docBlockContent(pageId), versions: await versions(pageId) };

  // At the same moment: two that come new, and two tabs that were open before the repair and come back with their old
  // copy, one as it was stored, one in which the editor has already taken out what it could not hold.
  const taken = editor.opened(state);
  const clients = await Promise.all([
    connect(pageId, owner.token),
    connect(pageId, viewer.token),
    connect(pageId, owner.token, state),
    connect(pageId, owner.token, taken),
    connect(pageId, viewer.token, taken),
  ]);
  const ready = await Promise.all(clients.map((client) => client.waitFor('ready')));
  assert.deepEqual(ready.map((message) => message.readOnly), [false, true, false, false, true]);
  for (const client of clients) await shows(client, NEW_CALLOUTS);
  // What the editors then make of it: nothing is taken out any more.
  for (const client of clients) {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, editor.opened(Y.encodeStateAsUpdate(client.doc)));
    assert.deepEqual(docJson(copy), NEW_CALLOUTS);
    assert.equal(client.control.some((m) => m.type === 'reload' || m.type === 'error'), false);
  }
  await closeAllCollabRooms();
  assert.equal(inOrder(JSON.parse(await docBlockContent(pageId)) as DocNode), inOrder(OLD_CALLOUTS));
  assert.ok((await versions(pageId)).every(({ content }) => inOrder(content) === inOrder(OLD_CALLOUTS)));
  assert.deepEqual((await versions(pageId))[0], before.versions[0], 'the history still has the page as it was');
});

test('a stored live state with blocks in a callout, opened by viewers only: repaired once, and nothing is saved by it', async () => {
  const owner = await registerUser('callout-viewers');
  const viewer = await addMember(owner.token, owner.workspaceId, 'viewer');
  const { pageId, state } = await oldCallouts(owner.token, owner.workspaceId);
  const before = { block: await docBlockContent(pageId), versions: await versions(pageId) };
  const [first, back] = await Promise.all([connect(pageId, viewer.token), connect(pageId, viewer.token, editor.opened(state))]);
  for (const client of [first, back]) await shows(client, NEW_CALLOUTS);
  await closeAllCollabRooms();
  const repaired = (await storedYState(pageId))!;
  assert.notDeepEqual(repaired, Buffer.from(state));

  const again = await connect(pageId, viewer.token, Y.encodeStateAsUpdate(first.doc));
  await shows(again, NEW_CALLOUTS);
  await closeAllCollabRooms();
  assert.deepEqual(await storedYState(pageId), repaired, 'the second time there is nothing to repair');
  assert.deepEqual({ block: await docBlockContent(pageId), versions: await versions(pageId) }, before);

  // The first edit saves the repaired page, and the history keeps the one from before.
  const writer = await connect(pageId, owner.token);
  await shows(writer, NEW_CALLOUTS);
  appendParagraph(writer.doc, 'typed');
  await waitUntil(async () => (await docBlockContent(pageId)).includes('typed'));
  assert.deepEqual(JSON.parse(await docBlockContent(pageId)), page(...NEW_CALLOUTS.content!, p('typed')));
  const now = await versions(pageId);
  assert.ok(now.every(({ content }) => inOrder(content).startsWith(inOrder(OLD_CALLOUTS))), 'no version without the words');
});

test('a stored Y state over 8 MB is never applied: the room opens read-only', async () => {
  const owner = await registerUser('legacy-big-y');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Big Y');
  const version = (await superC.query(`SELECT version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId])).rows[0].version as number;
  const big = docJsonToYDoc({ type: 'doc', content: Array.from({ length: 45 }, (_, i) => para(`${i}`.padEnd(199_000, 'y'))) });
  const state = await plantYState(pageId, version, big);
  assert.ok(state.byteLength > 8 * 1024 * 1024);

  const c = await connect(pageId, owner.token);
  assert.equal((await c.waitFor('ready')).readOnly, true);
  assert.equal((await c.waitFor('error')).code, 'document_invalid');
  assert.equal(c.doc.getXmlFragment('default').length, 0);
  c.ws.close();
  await c.closed;
  await closeAllCollabRooms();
  assert.equal(((await storedYState(pageId)) as Buffer).byteLength, state.byteLength, 'stored state untouched');
});

test('a hostile edit in a normalised legacy room is still rejected: poison, reload, ban', async () => {
  const owner = await registerUser('legacy-hostile-owner');
  const bad = await addMember(owner.token, owner.workspaceId, 'editor');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Legacy hostile edit');
  const version = await plantDocBlock(pageId, JSON.stringify(FIXTURES.h4Collapsible.legacy));
  await plantYState(pageId, version, docJsonToYDoc(FIXTURES.h4Collapsible.legacy));

  const c1 = await connect(pageId, owner.token);
  await c1.waitFor('ready');
  const cBad = await connect(pageId, bad.token);
  await cBad.waitFor('ready');
  await waitUntil(() => JSON.stringify(docJson(cBad.doc)).includes('LegacyH4Body'));
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'click', { link: { href: 'javascript:alert(1)' } });
  p.insert(0, [t]);
  cBad.doc.getXmlFragment('default').insert(0, [p]);

  await c1.waitFor('reload');
  await cBad.closed;
  const banned = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(bad.token), payload: { pageId } });
  assert.equal(banned.statusCode, 403);
  assert.ok(!(await docBlockContent(pageId)).includes('javascript:'));
});

test('a stored Y state that cannot be made valid (javascript: link) opens read-only with an error and is never overwritten', async () => {
  const owner = await registerUser('legacy-locked-y');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Locked Y');
  const blockBefore = await docBlockContent(pageId);
  const version = (await superC.query(`SELECT version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId])).rows[0].version as number;
  const hostile = docJsonToYDoc(FIXTURES.codeTs.legacy);
  const p = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  t.insert(0, 'HostileStoredText', { link: { href: 'javascript:alert(1)' } });
  p.insert(0, [t]);
  hostile.getXmlFragment('default').insert(0, [p]);
  const stateBefore = await plantYState(pageId, version, hostile);
  setCollabWriterForTest({ ...SAVE_SOON, accessRecheckMs: 50 });

  const c = await connect(pageId, owner.token);
  const ready = await c.waitFor('ready');
  assert.equal(ready.readOnly, true, 'locked room is read-only for the owner');
  const err = await c.waitFor('error');
  assert.equal(err.code, 'document_invalid');
  assert.equal(c.doc.getXmlFragment('default').length, 0, 'nothing invalid is served');

  appendParagraph(c.doc, 'OverwriteAttempt');
  // Several access re-checks pass; the room must stay read-only (owner access does not re-open writing).
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(c.control.some((m) => m.type === 'readOnly' && m.readOnly === false), false);
  assert.equal(c.ws.readyState, WebSocket.OPEN, 'not poisoned, not closed');
  assert.deepEqual(new Uint8Array((await storedYState(pageId)) as Buffer), stateBefore, 'stored Y state untouched');
  assert.equal(await docBlockContent(pageId), blockBefore, 'stored page untouched');
  const again = await app.inject({ method: 'POST', url: '/collab/ticket', headers: auth(owner.token), payload: { pageId } });
  assert.equal(again.statusCode, 200, 'the reader is not banned');
  c.ws.close();
  await c.closed;
  await closeAllCollabRooms();
  assert.equal(await docBlockContent(pageId), blockBefore, 'still untouched after the room closes');
});

test('a doc block the sanitiser cannot read opens read-only instead of an empty editable doc', async () => {
  const owner = await registerUser('legacy-locked-json');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Locked JSON');
  await plantDocBlock(pageId, '{"type":"doc","content":[ not json');

  const c = await connect(pageId, owner.token);
  assert.equal((await c.waitFor('ready')).readOnly, true);
  assert.equal((await c.waitFor('error')).code, 'document_invalid');
  appendParagraph(c.doc, 'OverwriteAttempt');
  await new Promise((r) => setTimeout(r, 300));
  c.ws.close();
  await c.closed;
  await closeAllCollabRooms();
  assert.equal(await docBlockContent(pageId), '{"type":"doc","content":[ not json');
  assert.equal(await storedYState(pageId), null);
});

test('a doc block too large for collaboration opens read-only instead of an empty editable doc', async () => {
  const owner = await registerUser('legacy-locked-big');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Locked big');
  const big = JSON.stringify({ type: 'doc', content: Array.from({ length: 45 }, (_, i) => para(`${i}`.padEnd(199_000, 'x'))) });
  await plantDocBlock(pageId, big);

  const c = await connect(pageId, owner.token);
  assert.equal((await c.waitFor('ready')).readOnly, true);
  assert.equal((await c.waitFor('error')).code, 'document_invalid');
  c.ws.close();
  await c.closed;
  await closeAllCollabRooms();
  assert.equal((await docBlockContent(pageId)).length, big.length);
});

test('a doc block with no content opens an empty, editable room', async () => {
  const owner = await registerUser('legacy-empty');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Empty');
  await plantDocBlock(pageId, '{"type":"doc"}');
  const c = await connect(pageId, owner.token);
  assert.equal((await c.waitFor('ready')).readOnly, false);
  appendParagraph(c.doc, 'FirstWordsOnEmptyPage');
  await waitUntil(async () => (await docBlockContent(pageId)).includes('FirstWordsOnEmptyPage'), 9000);
  assert.equal(c.control.some((m) => m.type === 'error'), false);
  c.ws.close();
  await c.closed;
});

test('a queued projection is not replaced by a locked room\'s empty stand-in: the edit still reaches the page', async () => {
  const owner = await registerUser('legacy-locked-pending');
  const pageId = await createPageWithDocBlock(owner.token, owner.workspaceId, 'Locked pending');
  let failMaterialize = true;
  setCollabWriterForTest({
    roomIdleCloseMs: 30,
    flushBackoffBaseMs: 10,
    flushMaxRetryWindowMs: 25,
    pendingProjectionRetryMs: 50,
    materializeDoc: async (actor, pid, content, expected) => {
      if (failMaterialize) throw new Error('simulated materialize failure');
      return materializeDocBlock(actor, pid, content, expected);
    },
  });
  try {
    const c1 = await connect(pageId, owner.token);
    await c1.waitFor('ready');
    appendParagraph(c1.doc, 'PendingEditBeforeLock');
    await waitUntil(async () => {
      const y = await storedYState(pageId);
      if (!y) return false;
      const d = new Y.Doc();
      Y.applyUpdate(d, new Uint8Array(y));
      return d.getXmlFragment('default').toString().includes('PendingEditBeforeLock');
    });
    c1.ws.close();
    await c1.closed;
    await waitUntil(() => getRoomClientCount(pageId) === 0, 2000);
    await new Promise((r) => setTimeout(r, 120));

    // The stored Y state is now one that cannot be made valid: the reopened room locks.
    const version = (await superC.query(`SELECT version FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId])).rows[0].version as number;
    const hostile = new Y.Doc();
    hostile.getXmlFragment('default').insert(0, [new Y.XmlElement('script')]);
    await plantYState(pageId, version, hostile);

    const c2 = await connect(pageId, owner.token);
    assert.equal((await c2.waitFor('ready')).readOnly, true);
    c2.ws.close();
    await c2.closed;
    await new Promise((r) => setTimeout(r, 150));

    failMaterialize = false;
    await waitUntil(async () => (await docBlockContent(pageId)).includes('PendingEditBeforeLock'), 4000);
  } finally {
    setCollabWriterForTest(null);
  }
});
