// Jotbury — outbound webhook precision for automation jobs (2026-12-18).
//
//  1. Row events (row.created / row.updated / row.deleted) carry `databaseId`, the database the row belongs to, computed
//     by the SECURITY DEFINER enqueue function (from the row page, or for a hard-deleted row from the audit entry,
//     checked against the workspace's databases). Other events carry no `databaseId` key.
//  2. A webhook may hold a database filter (`databaseIds`, max 50, unique, each a database in the same workspace that
//     the caller can read). Non-empty: row events are delivered only for those databases; other events are unaffected.
//     Empty (the default, and every webhook created before this change): no filter.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { softDeleteRow } from '../src/databases/service.ts';
import { withIdentity } from '../src/middleware/auth.ts';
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
// Webhooks this file creates. Their pending deliveries point at a dead local port; the delivery claim is global, so they
// are removed in after() or a later file's worker run would claim them before its own.
const createdHooks: string[] = [];

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const parse = (body: string): Json => JSON.parse(body) as Json;
const ROW_EVENTS = ['row.created', 'row.updated', 'row.deleted'];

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
  const email = `whdb-${label}-${uniq}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = parse(reg.body);
  const ws = parse((await app.inject({ method: 'GET', url: '/workspaces', headers: auth(body.accessToken) })).body);
  return { userId: body.user.id, email, jwt: body.accessToken, workspaceId: ws[0].id };
}

async function inviteAdmin(inviter: Actor, invitee: Actor): Promise<void> {
  const inv = await app.inject({
    method: 'POST',
    url: '/invites',
    headers: auth(inviter.jwt),
    payload: { workspaceId: inviter.workspaceId, email: invitee.email, role: 'admin' },
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const acc = await app.inject({ method: 'POST', url: '/invites/accept', headers: auth(invitee.jwt), payload: { token: await mailedInviteToken(inv) } });
  assert.equal(acc.statusCode, 200, acc.body);
}

async function call(actor: Actor, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({ method, url, headers: auth(actor.jwt), ...(payload === undefined ? {} : { payload: payload as Json }) });
  return { status: res.statusCode, body: res.body ? parse(res.body) : ({} as Json) };
}

async function createDb(actor: Actor, name: string, parentId?: string): Promise<string> {
  const res = await call(actor, 'POST', `/workspaces/${actor.workspaceId}/databases`, { name, ...(parentId ? { parentId } : {}) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.id ?? res.body.database?.id) as string;
}

async function createRow(actor: Actor, dbId: string, title = 'Row'): Promise<string> {
  const res = await call(actor, 'POST', `/databases/${dbId}/rows`, { title });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return (res.body.id ?? res.body.row?.id) as string;
}

async function createHook(actor: Actor, extra: Json = {}, events: string[] = [...ROW_EVENTS, 'page.create']) {
  const res = await call(actor, 'POST', `/workspaces/${actor.workspaceId}/webhooks`, { url: 'http://127.0.0.1:8080/hook', events, ...extra });
  if (res.status === 201) createdHooks.push(res.body.id);
  return res;
}

async function payloads(webhookId: string): Promise<Json[]> {
  const r = await superC.query<{ payload: Json }>(
    'SELECT payload FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at, id',
    [webhookId],
  );
  return r.rows.map((x) => x.payload);
}

test('row events carry the databaseId of their database (create, update, hard and soft delete); page events carry none', async () => {
  const owner = await registerActor('payload');
  const hook = await createHook(owner);
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  const dbA = await createDb(owner, 'Journey A');
  const rowHard = await createRow(owner, dbA, 'hard');
  const rowSoft = await createRow(owner, dbA, 'soft');
  assert.equal((await call(owner, 'PATCH', `/rows/${rowHard}`, { title: 'renamed' })).status, 200);
  assert.equal((await call(owner, 'DELETE', `/rows/${rowHard}`)).status, 200);
  await softDeleteRow(owner.userId, rowSoft);
  assert.equal((await call(owner, 'POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'plain' })).status, 200);

  const all = await payloads(hook.body.id);
  const rowPayloads = all.filter((p) => ROW_EVENTS.includes(p.event));
  const seen = rowPayloads.map((p) => `${p.event}:${p.targetId === rowHard ? 'hard' : 'soft'}`).sort();
  assert.deepEqual(seen, ['row.created:hard', 'row.created:soft', 'row.deleted:hard', 'row.deleted:soft', 'row.updated:hard']);
  for (const p of rowPayloads) {
    assert.equal(p.databaseId, dbA, `${p.event} carries the database id`);
    assert.deepEqual(
      Object.keys(p).sort(),
      ['actorId', 'auditId', 'databaseId', 'event', 'targetId', 'targetType', 'timestamp', 'workspaceId'],
      'ids only: no titles or values',
    );
  }
  const pageCreate = all.filter((p) => p.event === 'page.create');
  assert.equal(pageCreate.length, 1, 'the plain page is a page.create');
  for (const p of pageCreate) assert.equal('databaseId' in p, false, 'non-row events carry no databaseId key');
  assert.ok(!JSON.stringify(all).includes('renamed') && !JSON.stringify(all).includes('Journey A'), 'no titles or names');
});

test('a webhook filtered to database A gets row events of A only, still gets page.create; an unfiltered one gets both', async () => {
  const owner = await registerActor('filter');
  const dbA = await createDb(owner, 'A');
  const dbB = await createDb(owner, 'B');
  const filtered = await createHook(owner, { databaseIds: [dbA] });
  assert.equal(filtered.status, 201, JSON.stringify(filtered.body));
  assert.deepEqual(filtered.body.databaseIds, [dbA]);
  const open = await createHook(owner);
  assert.equal(open.status, 201);
  assert.deepEqual(open.body.databaseIds, [], 'no filter by default');

  const rowA = await createRow(owner, dbA);
  const rowB = await createRow(owner, dbB);
  const page = await call(owner, 'POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'plain page' });
  assert.equal(page.status, 200);

  const f = await payloads(filtered.body.id);
  assert.deepEqual(f.filter((p) => p.event === 'row.created').map((p) => p.targetId), [rowA]);
  assert.ok(f.some((p) => p.event === 'page.create' && p.targetId === page.body.id), 'non-row events are not filtered');
  const o = await payloads(open.body.id);
  assert.deepEqual(o.filter((p) => p.event === 'row.created').map((p) => p.targetId).sort(), [rowA, rowB].sort());

  // Reads return the filter; PATCH with [] clears it, after which B's rows reach the webhook too.
  const list = await call(owner, 'GET', `/workspaces/${owner.workspaceId}/webhooks`);
  assert.deepEqual(list.body.items.find((w: Json) => w.id === filtered.body.id).databaseIds, [dbA]);
  const cleared = await call(owner, 'PATCH', `/webhooks/${filtered.body.id}`, { databaseIds: [] });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(cleared.body.databaseIds, []);
  const rowB2 = await createRow(owner, dbB);
  assert.ok((await payloads(filtered.body.id)).some((p) => p.event === 'row.created' && p.targetId === rowB2));

  // PATCH can set a filter again, and a PATCH of other fields leaves it alone.
  const set = await call(owner, 'PATCH', `/webhooks/${filtered.body.id}`, { databaseIds: [dbB] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.databaseIds, [dbB]);
  const other = await call(owner, 'PATCH', `/webhooks/${filtered.body.id}`, { enabled: true });
  assert.deepEqual(other.body.databaseIds, [dbB]);
});

test('a hard-deleted row of a private database is never delivered (visibility taken from the database host page)', async () => {
  const owner = await registerActor('private');
  const hook = await createHook(owner);
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  const priv = await call(owner, 'POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'secret', visibility: 'private' });
  assert.equal(priv.status, 200, JSON.stringify(priv.body));
  const db = await createDb(owner, 'Private db', priv.body.id);
  const row = await createRow(owner, db);
  assert.equal((await call(owner, 'DELETE', `/rows/${row}`)).status, 200);
  const all = await payloads(hook.body.id);
  assert.equal(all.filter((p) => p.targetId === row).length, 0, 'no event about a private row, before or after it is deleted');
  assert.ok(!JSON.stringify(all).includes(db), 'the private database id is never sent');
});

test('databaseIds validation: foreign, unreadable or unknown databases, more than 50, duplicates', async () => {
  const owner = await registerActor('val-owner');
  const admin = await registerActor('val-admin');
  const stranger = await registerActor('val-stranger');
  await inviteAdmin(owner, admin);
  const mine = await createDb(owner, 'Mine');
  const priv = await call(owner, 'POST', `/workspaces/${owner.workspaceId}/pages`, { title: 'owner only', visibility: 'private' });
  const privateDb = await createDb(owner, 'Owner private', priv.body.id);
  const foreignDb = await createDb(stranger, 'Elsewhere');

  const asAdmin = (extra: Json) =>
    call(admin, 'POST', `/workspaces/${owner.workspaceId}/webhooks`, { url: 'http://127.0.0.1:8080/hook', events: ['row.created'], ...extra });

  const foreign = await asAdmin({ databaseIds: [foreignDb] });
  const unreadable = await asAdmin({ databaseIds: [privateDb] });
  const unknown = await asAdmin({ databaseIds: [crypto.randomUUID()] });
  for (const r of [foreign, unreadable, unknown]) assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.deepEqual(foreign.body, unknown.body, 'a database in another workspace answers exactly like one that does not exist');
  assert.deepEqual(unreadable.body, unknown.body, 'and so does one the caller cannot read');

  const tooMany = await asAdmin({ databaseIds: Array.from({ length: 51 }, () => crypto.randomUUID()) });
  assert.equal(tooMany.status, 400);
  const dupes = await asAdmin({ databaseIds: [mine, mine] });
  assert.equal(dupes.status, 400);
  const notStrings = await asAdmin({ databaseIds: [''] });
  assert.equal(notStrings.status, 400);

  const ok = await asAdmin({ databaseIds: [mine] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  createdHooks.push(ok.body.id);
  assert.deepEqual(ok.body.databaseIds, [mine]);
  const badPatch = await call(admin, 'PATCH', `/webhooks/${ok.body.id}`, { databaseIds: [foreignDb] });
  assert.equal(badPatch.status, 400);
  assert.deepEqual(badPatch.body, unknown.body);
  const after = await call(admin, 'GET', `/workspaces/${owner.workspaceId}/webhooks`);
  assert.deepEqual(after.body.items.find((w: Json) => w.id === ok.body.id).databaseIds, [mine], 'a refused PATCH changes nothing');
  assert.equal((await call(admin, 'PATCH', `/webhooks/${ok.body.id}`, { databaseIds: [mine, mine] })).status, 400);
  assert.equal((await call(admin, 'PATCH', `/webhooks/${crypto.randomUUID()}`, { databaseIds: [mine] })).status, 404);
});

test('the enqueue function is the source of truth: it overrides a wrong databaseId and strips it from non-row events', async () => {
  const owner = await registerActor('truth');
  const hook = await createHook(owner, {}, ['row.updated', 'page.update']);
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  const dbA = await createDb(owner, 'Truth A');
  const dbB = await createDb(owner, 'Truth B');
  const row = await createRow(owner, dbA);
  const enqueue = (event: string, payload: Json) =>
    withIdentity(owner.userId, (tx) =>
      tx.$queryRawUnsafe(
        'SELECT public.enqueue_webhook_deliveries($1, $2, $3::jsonb)',
        owner.workspaceId,
        event,
        JSON.stringify({ event, workspaceId: owner.workspaceId, ...payload }),
      ),
    );
  await enqueue('row.updated', { targetType: 'row', targetId: row, databaseId: dbB });
  await enqueue('row.updated', { targetType: 'row', targetId: crypto.randomUUID(), databaseId: crypto.randomUUID() });
  await enqueue('page.update', { targetType: 'page', targetId: row, databaseId: dbB });
  const all = await payloads(hook.body.id);
  assert.equal(all.find((p) => p.targetId === row && p.event === 'row.updated')?.databaseId, dbA, 'the row page decides');
  const gone = all.find((p) => p.event === 'row.updated' && p.targetId !== row);
  assert.ok(gone && 'databaseId' in gone && gone.databaseId === null, 'an unknown database from the caller becomes null');
  const page = all.find((p) => p.event === 'page.update');
  assert.ok(page && !('databaseId' in page), 'a non-row event never carries the key');
});

test('an unexpected error in a webhook route is rethrown (plain 500, no error text)', async () => {
  const owner = await registerActor('rethrow');
  // An error that is none of the mapped ones.
  const failing = mock.method(appUserPrisma, '$transaction', async () => {
    throw new Error('invalid byte sequence for encoding "UTF8": 0x00');
  });
  const res = await call(owner, 'PATCH', `/webhooks/${crypto.randomUUID()}`, { databaseIds: [] }).finally(() => failing.mock.restore());
  assert.equal(failing.mock.callCount(), 1);
  assert.equal(res.status, 500, JSON.stringify(res.body));
  assert.ok(!JSON.stringify(res.body).includes('0x00'), 'no database error text');
});

test('another admin never sees a filtered database it cannot read: hidden in list and PATCH answers, kept, delivery ids redacted', async () => {
  const a = await registerActor('hide-a');
  const b = await registerActor('hide-b');
  await inviteAdmin(a, b);
  // A's private database (B cannot read it) and a teamspace database (B is not in the teamspace, A is).
  const priv = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'A only', visibility: 'private' });
  assert.equal(priv.status, 200, JSON.stringify(priv.body));
  const privateDb = await createDb(a, 'A private', priv.body.id);
  const ts = await call(a, 'POST', `/workspaces/${a.workspaceId}/teamspaces`, { name: `T-${crypto.randomUUID().slice(0, 8)}` });
  assert.equal(ts.status, 200, JSON.stringify(ts.body));
  const tsPage = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'T host', visibility: 'teamspace', teamspaceId: ts.body.id });
  assert.equal(tsPage.status, 200, JSON.stringify(tsPage.body));
  const tsDb = await createDb(a, 'T db', tsPage.body.id);
  const shared = await createDb(a, 'Shared');
  assert.equal((await call(b, 'GET', `/databases/${privateDb}`)).status, 404, 'precondition: B cannot read the private db');
  assert.equal((await call(b, 'GET', `/databases/${tsDb}`)).status, 404, 'precondition: B cannot read the teamspace db');

  const hook = await createHook(a, { databaseIds: [privateDb, tsDb, shared] });
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  assert.deepEqual(hook.body.databaseIds, [privateDb, tsDb, shared]);
  assert.equal(hook.body.hiddenDatabaseCount, 0);
  const id = hook.body.id as string;

  const seenBy = async (actor: Actor) =>
    (await call(actor, 'GET', `/workspaces/${a.workspaceId}/webhooks`)).body.items.find((w: Json) => w.id === id) as Json;
  assert.deepEqual((await seenBy(b)).databaseIds, [shared], 'B sees only the database it can read');
  assert.equal((await seenBy(b)).hiddenDatabaseCount, 2);
  assert.deepEqual((await seenBy(a)).databaseIds, [privateDb, tsDb, shared], 'A sees every id');
  assert.equal((await seenBy(a)).hiddenDatabaseCount, 0);

  // B may only disable a webhook filtered to databases it cannot read (review 2); the answer hides them too.
  const keep = await call(b, 'PATCH', `/webhooks/${id}`, { enabled: false });
  assert.equal(keep.status, 200, JSON.stringify(keep.body));
  assert.deepEqual(keep.body.databaseIds, [shared]);
  assert.equal(keep.body.hiddenDatabaseCount, 2);
  assert.equal((await call(a, 'PATCH', `/webhooks/${id}`, { enabled: true })).status, 200, 'A turns it back on');
  const rot = await call(b, 'POST', `/webhooks/${id}/rotate-secret`);
  assert.equal(rot.status, 200, JSON.stringify(rot.body));
  assert.deepEqual(rot.body.databaseIds, [shared]);
  assert.equal(rot.body.hiddenDatabaseCount, 2);
  const stored = await superC.query<{ database_ids: string[] }>('SELECT database_ids FROM webhooks WHERE id = $1', [id]);
  assert.deepEqual(stored.rows[0].database_ids, [privateDb, tsDb, shared], 'hidden ids intact');

  // B may not replace (or clear) a filter it cannot fully read; A may.
  for (const databaseIds of [[shared], []]) {
    const refused = await call(b, 'PATCH', `/webhooks/${id}`, { databaseIds });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'invalid input');
  }
  assert.deepEqual((await superC.query('SELECT database_ids FROM webhooks WHERE id = $1', [id])).rows[0].database_ids, [privateDb, tsDb, shared]);

  // Delivery history: a row event of the teamspace database names it to A, never to B.
  const row = await createRow(a, tsDb);
  const sharedRow = await createRow(a, shared);
  const deliveriesOf = async (actor: Actor) => {
    const r = await call(actor, 'GET', `/webhooks/${id}/deliveries`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.items as Json[];
  };
  const forA = await deliveriesOf(a);
  const forB = await deliveriesOf(b);
  const tsEvent = (items: Json[]) => items.find((d) => d.payload.targetId === row)!;
  const sharedEvent = (items: Json[]) => items.find((d) => d.payload.targetId === sharedRow)!;
  assert.equal(tsEvent(forA).payload.databaseId, tsDb, 'A reads the teamspace database id');
  const hiddenForB = forB.find((d) => d.event === 'row.created' && d.payload.databaseId === null)!;
  assert.equal(hiddenForB.payload.targetId, null, 'B gets null for it, and for its row id (review 2)');
  assert.ok(!JSON.stringify(forB).includes(tsDb) && !JSON.stringify(forB).includes(row), 'neither id appears in B’s history');
  assert.equal(sharedEvent(forB).payload.databaseId, shared, 'a database B can read stays named');

  // A replaces the filter; B now reads every filtered database, but A (the creator) is still in a teamspace B is not in,
  // so B may still only disable it (pen test 2026-12-18 item 1). Once B joins that teamspace, B may change it.
  const aPatch = await call(a, 'PATCH', `/webhooks/${id}`, { databaseIds: [shared] });
  assert.equal(aPatch.status, 200, JSON.stringify(aPatch.body));
  const stillBlind = await call(b, 'PATCH', `/webhooks/${id}`, { databaseIds: [] });
  assert.equal(stillBlind.status, 400, JSON.stringify(stillBlind.body));
  assert.equal((await call(a, 'POST', `/teamspaces/${ts.body.id}/members`, { userId: b.userId, role: 'editor' })).status, 200);
  const bPatch = await call(b, 'PATCH', `/webhooks/${id}`, { databaseIds: [] });
  assert.equal(bPatch.status, 200, JSON.stringify(bPatch.body));
  assert.deepEqual(bPatch.body.databaseIds, []);
  assert.equal(bPatch.body.hiddenDatabaseCount, 0);
});

/** A webhook A filters to a teamspace database (and one B can read), with admin B unable to read the private one. */
async function hiddenFilterFixture(label: string) {
  const a = await registerActor(`${label}-a`);
  const b = await registerActor(`${label}-b`);
  await inviteAdmin(a, b);
  // A teamspace database B cannot read (B is not in the teamspace): its row events are delivered, unlike a private one.
  const ts = await call(a, 'POST', `/workspaces/${a.workspaceId}/teamspaces`, { name: `T-${crypto.randomUUID().slice(0, 8)}` });
  assert.equal(ts.status, 200, JSON.stringify(ts.body));
  const tsPage = await call(a, 'POST', `/workspaces/${a.workspaceId}/pages`, { title: 'T host', visibility: 'teamspace', teamspaceId: ts.body.id });
  assert.equal(tsPage.status, 200, JSON.stringify(tsPage.body));
  const privateDb = await createDb(a, 'T db', tsPage.body.id);
  const shared = await createDb(a, 'Shared');
  assert.equal((await call(b, 'GET', `/databases/${privateDb}`)).status, 404, 'precondition: B cannot read the teamspace db');
  const hook = await createHook(a, { databaseIds: [privateDb, shared] });
  assert.equal(hook.status, 201, JSON.stringify(hook.body));
  return { a, b, privateDb, shared, id: hook.body.id as string };
}

async function storedHook(id: string) {
  const r = await superC.query<{ url: string; events: string[]; database_ids: string[]; enabled: boolean }>(
    'SELECT url, events, database_ids, enabled FROM webhooks WHERE id = $1',
    [id],
  );
  return r.rows[0];
}

test('review 2: an admin who cannot read every filtered database may only disable the webhook, never redirect it', async () => {
  const { a, b, id } = await hiddenFilterFixture('redirect');
  const before = await storedHook(id);
  // Start disabled so enabled:true is a real change.
  assert.equal((await call(a, 'PATCH', `/webhooks/${id}`, { enabled: false })).status, 200);
  const disabled = await storedHook(id);

  for (const patch of [
    { url: 'http://127.0.0.1:8082/attacker' },
    { events: ['row.created'] },
    { enabled: true },
    { enabled: false, url: 'http://127.0.0.1:8082/attacker' },
    { enabled: false, events: ['row.created'] },
    {},
  ]) {
    const refused = await call(b, 'PATCH', `/webhooks/${id}`, patch);
    assert.equal(refused.status, 400, `${JSON.stringify(patch)}: ${JSON.stringify(refused.body)}`);
    assert.equal(refused.body.error, 'invalid input');
    assert.deepEqual(await storedHook(id), disabled, `${JSON.stringify(patch)} left the webhook unchanged`);
  }
  // The refusal comes before the url is checked (and resolved): a url the SSRF guard would refuse gets the same answer.
  const early = await call(b, 'PATCH', `/webhooks/${id}`, { url: 'http://127.0.0.1:9/attacker' });
  assert.equal(early.status, 400);
  assert.deepEqual(early.body.issues?.[0]?.path, ['databaseIds'], JSON.stringify(early.body));
  assert.equal(disabled.url, before.url);
  assert.deepEqual(disabled.events, before.events);

  // Exactly { enabled: false } is allowed: B can always stop a webhook, never point it elsewhere.
  assert.equal((await call(a, 'PATCH', `/webhooks/${id}`, { enabled: true })).status, 200, 'A, who reads every id, may re-enable');
  const off = await call(b, 'PATCH', `/webhooks/${id}`, { enabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.body.enabled, false);
  assert.equal((await storedHook(id)).enabled, false);
  // A, who reads every id, may still change anything.
  const aPatch = await call(a, 'PATCH', `/webhooks/${id}`, { url: 'http://127.0.0.1:8081/hook', events: ['row.created'], enabled: true });
  assert.equal(aPatch.status, 200, JSON.stringify(aPatch.body));
});

test('review 2: a delivery whose databaseId is hidden from the caller also hides its row id (targetId)', async () => {
  const { a, b, privateDb, shared, id } = await hiddenFilterFixture('target');
  const hiddenRow = await createRow(a, privateDb);
  const sharedRow = await createRow(a, shared);
  const deliveriesOf = async (actor: Actor) => {
    const r = await call(actor, 'GET', `/webhooks/${id}/deliveries`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return (r.body.items as Json[]).filter((d) => d.event === 'row.created');
  };
  const forA = await deliveriesOf(a);
  assert.deepEqual(forA.map((d) => d.payload.targetId).sort(), [hiddenRow, sharedRow].sort(), 'A reads both row ids');
  const forB = await deliveriesOf(b);
  assert.equal(forB.length, 2);
  const hidden = forB.find((d) => d.payload.databaseId === null)!;
  assert.equal(hidden.payload.targetId, null, 'the row id is hidden with its database');
  assert.equal(hidden.payload.targetType, 'row');
  const named = forB.find((d) => d.payload.databaseId === shared)!;
  assert.equal(named.payload.targetId, sharedRow, 'a row of a readable database stays named');
  assert.ok(!JSON.stringify(forB).includes(hiddenRow) && !JSON.stringify(forB).includes(privateDb), 'neither id reaches B');
});
