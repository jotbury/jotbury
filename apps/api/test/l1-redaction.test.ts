// Jotbury — pen-test finding L-1 (2026-12-18, decision (a)): a workspace owner or admin never learns the id of content
// (page, row, database, comment) they cannot read, from webhook delivery history OR from the audit log (list and CSV).
// A caller who can read the content still gets every id.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';
import { SUPER_CFG } from './guests-helpers.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Actor {
  userId: string;
  email: string;
  jwt: string;
  workspaceId: string;
}

const ENV_KEYS = ['WEBHOOK_SECRET_KEY', 'WEBHOOK_ALLOW_HTTP', 'WEBHOOK_ALLOW_LOOPBACK_FOR_TEST'] as const;
const saved: Record<string, string | undefined> = {};
let app: App;
let superC: pg.Client;
const createdHooks: string[] = [];
const auth = (token: string) => ({ authorization: `Bearer ${token}` });

before(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.WEBHOOK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  process.env.WEBHOOK_ALLOW_HTTP = '1';
  process.env.WEBHOOK_ALLOW_LOOPBACK_FOR_TEST = '1';
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

after(async () => {
  if (createdHooks.length > 0) await superC.query('DELETE FROM webhooks WHERE id = ANY($1::text[])', [createdHooks]);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

async function registerActor(label: string): Promise<Actor> {
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const email = `l1-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as Json;
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body) as Json[];
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: ws[0].id };
}

async function call(actor: Actor, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: auth(actor.jwt), ...(payload === undefined ? {} : { payload: payload as Json }) });
  return { status: res.statusCode, text: res.body, body: res.body && res.headers['content-type']?.toString().includes('json') ? (JSON.parse(res.body) as Json) : ({} as Json) };
}

test('L-1: an admin who cannot read a private page, its comment, its database and its row gets none of their ids from deliveries or the audit log', async () => {
  const a = await registerActor('owner');
  const b = await registerActor('admin');
  const inv = await app.inject({ method: 'POST', url: '/invites', headers: auth(a.jwt), payload: { workspaceId: a.workspaceId, email: b.email, role: 'admin' } });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(b.jwt), payload: { token: await mailedInviteToken(inv) } });
  assert.equal(acc.statusCode, 200, acc.body);

  const hook = await call(a, 'POST', `/workspaces/${a.workspaceId}/webhooks`, {
    url: 'http://127.0.0.1:8080/hook',
    events: ['page.create', 'page.update', 'comment.create', 'row.created', 'row.updated', 'share.create'],
  });
  assert.equal(hook.status, 201, hook.text);
  createdHooks.push(hook.body.id);

  // Private content is never delivered to webhooks (enqueue rule), but is in the audit log; teamspace content A is in and B
  // is not reaches the delivery history. Both are unreadable to B.
  const ts = await call(a, 'POST', `/workspaces/${a.workspaceId}/teamspaces`, { name: `T-${crypto.randomUUID().slice(0, 8)}` });
  assert.equal(ts.status, 200, ts.text);
  const priv = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'T only', visibility: 'teamspace', teamspaceId: ts.body.id });
  assert.equal(priv.status, 200, priv.text);
  const privPage = priv.body.id as string;
  const own = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'A only', visibility: 'private' });
  assert.equal(own.status, 200, own.text);
  const ownPage = own.body.id as string;
  const open = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'Open page' });
  assert.equal(open.status, 200, open.text);
  const openPage = open.body.id as string;
  const cmt = await call(a, 'POST', `/pages/${privPage}/comments`, { body: 'private note' });
  assert.equal(cmt.status, 200, cmt.text);
  const privComment = cmt.body.id as string;
  const dbRes = await call(a, 'POST', `/workspaces/${a.workspaceId}/databases`, { name: 'A private db', parentId: privPage });
  assert.equal(dbRes.status, 200, dbRes.text);
  const privDb = (dbRes.body.id ?? dbRes.body.database?.id) as string;
  const rowRes = await call(a, 'POST', `/databases/${privDb}/rows`, { title: 'Row' });
  assert.equal(rowRes.status, 200, rowRes.text);
  const privRow = (rowRes.body.id ?? rowRes.body.row?.id) as string;
  assert.equal((await call(b, 'GET', `/pages/${privPage}`)).status, 404, 'precondition: B cannot read the teamspace page');
  assert.equal((await call(b, 'GET', `/pages/${ownPage}`)).status, 404, 'precondition: B cannot read the private page');

  const secrets = [privPage, privComment, privDb, privRow, ownPage];
  const deliveries = async (actor: Actor) => {
    const r = await call(actor, 'GET', `/webhooks/${hook.body.id}/deliveries?limit=100`);
    assert.equal(r.status, 200, r.text);
    return r.body.items as Json[];
  };
  const auditOf = async (actor: Actor) => {
    const r = await call(actor, 'GET', `/workspaces/${a.workspaceId}/audit?limit=200`);
    assert.equal(r.status, 200, r.text);
    return r;
  };

  // The audit ids of the private content, read straight from the table, must not reach B either.
  const auditIds = (await superC.query<{ id: string }>(
    `SELECT id FROM audit_log WHERE workspace_id = $1 AND (target_id = ANY($2::text[]) OR meta->>'pageId' = $3 OR meta->>'databaseId' = $4)`,
    [a.workspaceId, secrets, privPage, privDb],
  )).rows.map((r) => r.id);
  assert.ok(auditIds.length >= 4, 'the private content produced audit rows');

  const forB = await deliveries(b);
  const bText = JSON.stringify(forB);
  for (const s of secrets) assert.ok(!bText.includes(s), `delivery history hides ${s}`);
  for (const id of auditIds) assert.ok(!bText.includes(id), 'delivery history hides the audit id');
  for (const event of ['page.create', 'comment.create', 'row.created']) {
    const hidden = forB.find((d) => d.event === event && d.payload.targetId === null);
    assert.ok(hidden, `a ${event} of the teamspace content is listed with null ids`);
    assert.equal(hidden.payload.auditId, null);
  }
  assert.ok(forB.some((d) => d.payload.targetId === openPage), 'the page B can read keeps its id');

  const auditB = await auditOf(b);
  for (const s of secrets) assert.ok(!auditB.text.includes(s), `audit log hides ${s}`);
  const hiddenEntry = (auditB.body.items as Json[]).find((r) => r.action === 'comment.create' && r.targetId === null);
  assert.ok(hiddenEntry, 'the comment entry is kept, without its ids');
  assert.deepEqual(hiddenEntry.meta, { isReply: false, mentionCount: 0 }, 'unreadable pageId removed, non-id meta kept');
  assert.equal(hiddenEntry.targetType, 'comment');
  assert.ok((auditB.body.items as Json[]).some((r) => r.targetId === openPage), 'the readable page keeps its id in the audit log');
  const csvB = await call(b, 'GET', `/workspaces/${a.workspaceId}/audit/export.csv`);
  assert.equal(csvB.status, 200, csvB.text);
  for (const s of secrets) assert.ok(!csvB.text.includes(s), `csv export hides ${s}`);
  assert.ok(csvB.text.includes(openPage), 'csv keeps readable ids');

  // The owner can read all of it and gets every id.
  const forA = JSON.stringify(await deliveries(a));
  for (const s of secrets.filter((x) => x !== ownPage)) assert.ok(forA.includes(s), `owner delivery history shows ${s}`);
  const auditA = await auditOf(a);
  for (const s of secrets) assert.ok(auditA.text.includes(s), `owner audit log shows ${s}`);
  const csvA = await call(a, 'GET', `/workspaces/${a.workspaceId}/audit/export.csv`);
  for (const s of secrets) assert.ok(csvA.text.includes(s), `owner csv shows ${s}`);
});

test('L-1: audit lists with no rows, or only rows without content ids, still answer (no lookups needed)', async () => {
  const a = await registerActor('plain');
  const none = await call(a, 'GET', `/workspaces/${a.workspaceId}/audit?action=no.such.action`);
  assert.equal(none.status, 200, none.text);
  assert.deepEqual(none.body.items, []);
  const users = await call(a, 'GET', `/workspaces/${a.workspaceId}/audit?targetType=workspace`);
  assert.equal(users.status, 200, users.text);
  assert.ok((users.body.items as Json[]).every((r) => r.targetId !== null), 'rows without content ids keep their target');
  const csv = await call(a, 'GET', `/workspaces/${a.workspaceId}/audit/export.csv?action=no.such.action`);
  assert.equal(csv.status, 200, csv.text);
});

const none = { pages: new Set<string>(), databases: new Set<string>(), comments: new Set<string>() };

test('L-1: each id is redacted on its own; dependent ids go with hidden content; unresolvable tied targets are hidden', async () => {
  const { guardsOf, redactEntry } = await import('../src/redaction.ts');
  const readable = { pages: new Set(['pOK']), databases: new Set(['dOK']), comments: new Set(['cOK']) };

  // A readable row keeps its id when only its database is unreadable; propertyIds (of that database) go.
  const row = redactEntry({ targetType: 'row', targetId: 'pOK', meta: { databaseId: 'dBAD', propertyIds: ['x'], softDelete: true } }, readable);
  assert.equal(row.targetId, 'pOK');
  assert.deepEqual(row.meta, { softDelete: true });
  assert.equal(row.anyHidden, true);

  // A readable database id stays beside an unreadable page id; the unreadable one is removed alone.
  const both = redactEntry({ targetType: 'page', targetId: 'pBAD', meta: { databaseId: 'dOK', parentId: 'pOK', sourcePageId: 'pBAD', blockId: 'b1', visibility: 'private' } }, readable);
  assert.equal(both.targetId, null);
  assert.deepEqual(both.meta, { databaseId: 'dOK', parentId: 'pOK', visibility: 'private' });

  // pageIds is filtered per element; nothing hidden = dependents kept.
  const lst = redactEntry({ targetType: 'workspace', targetId: 'w1', meta: { pageIds: ['pOK', 'pBAD'], sourceCount: 2 } }, readable);
  assert.deepEqual(lst.meta, { pageIds: ['pOK'], sourceCount: 2 });
  assert.equal(lst.targetId, 'w1');
  const clean = redactEntry({ targetType: 'page', targetId: 'pOK', meta: { blockId: 'b1', pageIds: ['pOK'] } }, readable);
  assert.deepEqual(clean.meta, { blockId: 'b1', pageIds: ['pOK'] });
  assert.equal(clean.anyHidden, false);
  assert.deepEqual(redactEntry({ targetType: 'workspace', targetId: 'w1', meta: { pageIds: 'oops' } }, readable).meta, { pageIds: [] });

  // A property/view or file/image target is tied to its database/page; with no such id it cannot be checked, so it is hidden.
  assert.equal(redactEntry({ targetType: 'database_property', targetId: 'prop', meta: { type: 'text' } }, readable).targetId, null);
  assert.equal(redactEntry({ targetType: 'database_view', targetId: 'v', meta: { databaseId: 'dOK' } }, readable).targetId, 'v');
  assert.equal(redactEntry({ targetType: 'database_view', targetId: 'v', meta: { databaseId: 'dBAD' } }, readable).targetId, null);
  assert.equal(redactEntry({ targetType: 'image', targetId: 'img', meta: { pageId: 'pBAD' } }, readable).targetId, null);
  assert.equal(redactEntry({ targetType: 'file', targetId: 'f', meta: { pageId: 'pOK' } }, readable).targetId, 'f');
  assert.equal(redactEntry({ targetType: 'file', targetId: 'f', meta: {} }, readable).targetId, null);
  assert.equal(redactEntry({ targetType: 'database', targetId: 'dOK', meta: null }, readable).meta, null);
  assert.equal(redactEntry({ targetType: 'database', targetId: 'dBAD' }, readable).targetId, null);
  assert.equal(redactEntry({ targetType: 'comment', targetId: 'cBAD' }, readable).targetId, null);
  assert.equal(redactEntry({ targetType: 'comment', targetId: 'cOK' }, readable).targetId, 'cOK');
  assert.equal(redactEntry({ targetType: null, targetId: null }, none).targetId, null);

  // Payload: databaseId alone hidden keeps the readable target; auditId is for the caller to drop when anyHidden.
  const payload = redactEntry({ targetType: 'row', targetId: 'pOK', databaseId: 'dBAD' }, readable);
  assert.equal(payload.targetId, 'pOK');
  assert.equal(payload.databaseId, null);
  assert.equal(payload.anyHidden, true);
  assert.deepEqual(guardsOf({ targetType: 'row', targetId: 'p', meta: { pageIds: ['a', ''], parentId: 'b' }, databaseId: 'd' }), { pages: ['p', 'a', 'b'], databases: ['d'], comments: [] });
  assert.deepEqual(guardsOf({ targetType: 'database', targetId: 'd3', meta: ['x'] }), { pages: [], databases: ['d3'], comments: [] });
  assert.deepEqual(guardsOf({ targetType: 'comment', targetId: 'c1' }), { pages: [], databases: [], comments: ['c1'] });
  assert.deepEqual(guardsOf({ targetType: 'user', targetId: 'u1' }), { pages: [], databases: [], comments: [] });
});

test('L-1: a delivery of readable content stays whole; one with a single hidden id nulls only that id and the auditId', async () => {
  const a = await registerActor('del-a');
  const b = await registerActor('del-b');
  const inv = await app.inject({ method: 'POST', url: '/invites', headers: auth(a.jwt), payload: { workspaceId: a.workspaceId, email: b.email, role: 'admin' } });
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(b.jwt), payload: { token: await mailedInviteToken(inv) } });
  assert.equal(acc.statusCode, 200, acc.body);
  const hook = await call(a, 'POST', `/workspaces/${a.workspaceId}/webhooks`, { url: 'http://127.0.0.1:8080/hook', events: ['row.created'] });
  assert.equal(hook.status, 201, hook.text);
  createdHooks.push(hook.body.id);
  // A row page B can read, in a database whose id B cannot read: simulated by a payload naming an unreadable database.
  const open = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'Open' });
  const fakeDb = crypto.randomUUID();
  await superC.query(
    `INSERT INTO webhook_deliveries (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
     VALUES ($1, $2, $3, 'row.created', $4::jsonb, 'pending', 0, now() + interval '1 day', now())`,
    [crypto.randomUUID(), hook.body.id, a.workspaceId, JSON.stringify({ event: 'row.created', workspaceId: a.workspaceId, timestamp: new Date().toISOString(), actorId: a.userId, targetType: 'row', targetId: open.body.id, auditId: 'aud-1', databaseId: fakeDb })],
  );
  const items = (await call(b, 'GET', `/webhooks/${hook.body.id}/deliveries`)).body.items as Json[];
  const d = items.find((x) => x.event === 'row.created')!;
  assert.equal(d.payload.targetId, open.body.id, 'the readable row id stays');
  assert.equal(d.payload.databaseId, null, 'only the unreadable database id is nulled');
  assert.equal(d.payload.auditId, null, 'auditId goes when any id of the event is hidden');
});

test('L-1: a delivery whose payload names no content (no targetType/targetId, or non-string ones) is listed whole, auditId included', async () => {
  const a = await registerActor('notarget-a');
  const b = await registerActor('notarget-b');
  const inv = await app.inject({ method: 'POST', url: '/invites', headers: auth(a.jwt), payload: { workspaceId: a.workspaceId, email: b.email, role: 'admin' } });
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(b.jwt), payload: { token: await mailedInviteToken(inv) } });
  assert.equal(acc.statusCode, 200, acc.body);
  const hook = await call(a, 'POST', `/workspaces/${a.workspaceId}/webhooks`, { url: 'http://127.0.0.1:8080/hook', events: ['page.create'] });
  assert.equal(hook.status, 201, hook.text);
  createdHooks.push(hook.body.id);
  const seed = (payload: Json) =>
    superC.query(
      `INSERT INTO webhook_deliveries (id, webhook_id, workspace_id, event, payload, status, attempts, next_attempt_at, created_at)
       VALUES ($1, $2, $3, 'page.create', $4::jsonb, 'pending', 0, now() + interval '1 day', now())`,
      [crypto.randomUUID(), hook.body.id, a.workspaceId, JSON.stringify({ event: 'page.create', workspaceId: a.workspaceId, timestamp: new Date().toISOString(), actorId: a.userId, ...payload })],
    );
  await seed({ targetType: null, targetId: null, auditId: 'aud-null' });
  await seed({ targetType: 'page', targetId: 42, auditId: 'aud-num' });
  await seed({ targetType: 7, targetId: null, auditId: 'aud-numtype' });
  const items = (await call(b, 'GET', `/webhooks/${hook.body.id}/deliveries`)).body.items as Json[];
  const nul = items.find((x) => x.payload.auditId === 'aud-null');
  assert.ok(nul, 'a payload with null targetType/targetId has nothing to hide, so its auditId stays');
  assert.equal(nul.payload.targetId, null);
  assert.equal(nul.payload.targetType, null);
  const num = items.find((x) => x.payload.auditId === 'aud-num');
  assert.ok(num, 'non-string ids are not content ids: nothing is looked up or hidden');
  assert.equal(num.payload.targetId, 42);
  assert.equal(num.payload.targetType, 'page');
  const numType = items.find((x) => x.payload.auditId === 'aud-numtype');
  assert.ok(numType, 'a non-string targetType names no content either');
  assert.equal(numType.payload.targetType, 7);
});

test('L-1: the owner CSV export writes an empty target_id and {} meta for a row with no target and a JSON-null meta', async () => {
  const a = await registerActor('csvnull');
  const rowId = crypto.randomUUID();
  await superC.query(
    `INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, meta, created_at)
     VALUES ($1, $2, $3, 'user', 'csv.nulltarget', NULL, NULL, 'null'::jsonb, now())`,
    [rowId, a.workspaceId, a.userId],
  );
  const csv = await call(a, 'GET', `/workspaces/${a.workspaceId}/audit/export.csv?action=csv.nulltarget`);
  assert.equal(csv.status, 200, csv.text);
  const lines = csv.text.split('\r\n').filter((l) => l.length > 0);
  assert.equal(lines[0], 'created_at,action,actor_user_id,actor_name,actor_kind,target_type,target_id,ip,request_id,meta', 'owner columns');
  assert.equal(lines.length, 2, csv.text);
  const cells = lines[1].split(',');
  assert.deepEqual(cells.slice(1), ['csv.nulltarget', a.userId, 'csvnull', 'user', '', '', '', '', '{}']);
});

test('L-1: audit rows with ids in parentId, sourcePageId, pageIds[] or property targets without databaseId are redacted id by id (list and CSV)', async () => {
  const a = await registerActor('seed-a');
  const b = await registerActor('seed-b');
  const inv = await app.inject({ method: 'POST', url: '/invites', headers: auth(a.jwt), payload: { workspaceId: a.workspaceId, email: b.email, role: 'admin' } });
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(b.jwt), payload: { token: await mailedInviteToken(inv) } });
  assert.equal(acc.statusCode, 200, acc.body);
  const priv = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'Hidden', visibility: 'private' });
  const open = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'Open' });
  const hiddenId = priv.body.id as string;
  const openId = open.body.id as string;
  const propTarget = crypto.randomUUID();
  const seed = async (action: string, targetType: string, targetId: string, meta: Json) =>
    superC.query(
      `INSERT INTO audit_log (id, workspace_id, actor_user_id, actor_kind, action, target_type, target_id, meta, created_at)
       VALUES ($1, $2, $3, 'user', $4, $5, $6, $7::jsonb, now())`,
      [crypto.randomUUID(), a.workspaceId, a.userId, action, targetType, targetId, JSON.stringify(meta)],
    );
  await seed('page.create', 'page', openId, { parentId: hiddenId, visibility: 'workspace' });
  await seed('version.restore', 'page', openId, { sourcePageId: hiddenId, versionId: 'ver-1', asCopy: true });
  await seed('ai.ask', 'workspace', a.workspaceId, { pageIds: [openId, hiddenId], sourceCount: 2 });
  await seed('property.create', 'database_property', propTarget, { type: 'text' });

  const list = await call(b, 'GET', `/workspaces/${a.workspaceId}/audit?limit=200`);
  const csv = await call(b, 'GET', `/workspaces/${a.workspaceId}/audit/export.csv`);
  for (const text of [list.text, csv.text]) {
    assert.ok(!text.includes(hiddenId), 'the hidden page id appears nowhere');
    assert.ok(!text.includes(propTarget), 'a property target with no databaseId is hidden');
    assert.ok(text.includes(openId), 'the readable page id stays');
  }
  const items = list.body.items as Json[];
  const create = items.find((r) => r.action === 'page.create' && r.meta.visibility === 'workspace')!;
  assert.equal(create.targetId, openId, 'a readable target keeps its id although parentId is hidden');
  assert.deepEqual(create.meta, { visibility: 'workspace' });
  const restore = items.find((r) => r.action === 'version.restore')!;
  assert.deepEqual(restore.meta, { asCopy: true }, 'sourcePageId and its version id removed, flag kept');
  assert.deepEqual(items.find((r) => r.action === 'ai.ask')!.meta, { pageIds: [openId], sourceCount: 2 });
  assert.equal(items.find((r) => r.action === 'property.create')!.targetId, null);
  const ownerList = (await call(a, 'GET', `/workspaces/${a.workspaceId}/audit?limit=200`)).text;
  assert.ok(ownerList.includes(hiddenId), 'owner keeps ids it can read');
  assert.ok(!ownerList.includes(propTarget), 'a property target that names no database cannot be checked, so it is hidden from everyone');
});

test('L-1: every meta key an audit emitter writes is classified in META_KEYS (a new id-bearing key must be classified)', async () => {
  const ts = (await import('typescript')).default;
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { META_KEYS } = await import('../src/redaction.ts');
  const root = path.resolve(import.meta.dirname, '../src');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(root);
  const found = new Map<string, string>(); // key -> first file
  let emitters = 0;
  const keysIn = (node: import('typescript').Node, file: string): void => {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.getText();
      if (!found.has(name)) found.set(name, file);
    }
    ts.forEachChild(node, (c) => keysIn(c, file));
  };
  for (const file of files) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: import('typescript').Node): void => {
      if (ts.isCallExpression(node) && /^(audit|auditStrict)$/.test(node.expression.getText()) && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        emitters++;
        for (const prop of node.arguments[0].properties) {
          if (ts.isPropertyAssignment(prop) && prop.name.getText() === 'meta' && ts.isObjectLiteralExpression(prop.initializer)) {
            // Only the keys of the meta literal itself (shorthand or key: value, including inside spreads), not the
            // keys of nested value expressions' own objects.
            for (const k of prop.initializer.properties) keysIn(k, path.relative(root, file));
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.ok(emitters >= 60, `scanned the audit emitters (${emitters})`);
  const unclassified = [...found].filter(([k]) => !(k in META_KEYS));
  assert.deepEqual(unclassified, [], 'classify these meta keys in redaction.ts META_KEYS (page / pages / database / dependent / plain)');
});
