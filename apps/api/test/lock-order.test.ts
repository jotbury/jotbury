// Lock order (2026-12-17): two writers that touch the same pages in opposite orders must never deadlock. Every
// row/page writer locks all the pages it will touch, in id order, before it changes anything, and the commit-time
// "Edited" stamp only takes pages already held. These tests race real HTTP writes in pairs and accept every outcome
// a user can see from an ordinary race (200/201/204/404/409) but never a 500 (Postgres 40P01 deadlock).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { PageLockConflictError, ensureDatabaseHostsLocked, ensurePagesLocked } from '../src/page-locks.ts';
import { mailedInviteToken } from './helpers/invite-token.ts';

type App = ReturnType<typeof buildApp>;
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
interface Actor { userId: string; token: string; ws: string }
type Json = Record<string, any>;

const ROUNDS = Number(process.env.LOCK_ORDER_ROUNDS ?? 60);
const ALLOWED = new Set([200, 201, 204, 404, 409]);

let app: App;
let owner: Actor;

async function call(method: Method, url: string, payload?: Json) {
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${owner.token}` }, ...(payload ? { payload } : {}) });
  const isJson = (res.headers['content-type'] ?? '').toString().includes('json');
  return { status: res.statusCode, body: isJson ? (JSON.parse(res.body) as any) : res.body };
}
async function ok(method: Method, url: string, payload?: Json) {
  const res = await call(method, url, payload);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

before(async () => {
  app = buildApp();
  await app.ready();
  const email = `lockorder-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Lock order' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  owner = { userId: body.user.id, token: body.accessToken, ws: '' };
  owner.ws = (await ok('GET', '/workspaces'))[0].id;
});

after(async () => {
  await app.close();
  await appUserPrisma.$disconnect();
  await appAuthPrisma.$disconnect();
});

interface Pair { dbA: Json; dbB: Json; rel: string; back: string; textA: string; textB: string }

// Two databases joined by a two-way relation (rel on A, back on B), each with a text column. With same=true it is a
// self-relation inside one database (both rows share the hosting page).
async function setup(label: string, same = false): Promise<Pair> {
  const dbA = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: `${label} A` });
  const dbB = same ? dbA : await ok('POST', `/workspaces/${owner.ws}/databases`, { name: `${label} B` });
  const rel = await ok('POST', `/databases/${dbA.id}/properties`, {
    name: 'Rel', type: 'relation', config: { targetDatabaseId: dbB.id, limit: 'many' }, createBack: true, backName: 'Back',
  });
  const back = rel.backPropertyId ?? rel.config?.backPropertyId;
  assert.ok(back, `back property id in ${JSON.stringify(rel)}`);
  const textA = (await ok('POST', `/databases/${dbA.id}/properties`, { name: 'NoteA', type: 'text' })).id;
  const textB = same ? textA : (await ok('POST', `/databases/${dbB.id}/properties`, { name: 'NoteB', type: 'text' })).id;
  return { dbA, dbB, rel: rel.id, back, textA, textB };
}

// Status counts per test, printed so a run shows what a race produced (e.g. how many 409s).
let tally: Record<string, number> = {};
// (keys like 'mixed/delete#2:409' name the operation: index in the round's Promise.all)

function check(label: string, round: number, results: Array<{ status: number; body: unknown }>, bad: string[]) {
  results.forEach((r, i) => {
    tally[r.status] = (tally[r.status] ?? 0) + 1;
    if (r.status !== 200 && r.status !== 201) {
      const key = `${label}#${i}:${r.status}`;
      tally[key] = (tally[key] ?? 0) + 1;
    }
    if (!ALLOWED.has(r.status)) bad.push(`${label} round ${round}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  });
}

function report(name: string) {
  console.log(`lock-order ${name}: ${JSON.stringify(tally)}`);
  const t = tally;
  tally = {};
  return t;
}

async function raceLinkedSaves(label: string, same: boolean) {
  const p = await setup(label, same);
  const a = await ok('POST', `/databases/${p.dbA.id}/rows`, { title: 'a' });
  const b = await ok('POST', `/databases/${p.dbB.id}/rows`, { title: 'b' });
  await ok('PATCH', `/rows/${a.id}`, { values: { [p.rel]: [b.id] } });
  const bad: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const link = i % 3 !== 2;
    const results = await Promise.all([
      call('PATCH', `/rows/${a.id}`, { values: { [p.rel]: link ? [b.id] : [], [p.textA]: `a${i}` } }),
      call('PATCH', `/rows/${b.id}`, { values: { [p.back]: link ? [a.id] : [], [p.textB]: `b${i}` } }),
    ]);
    check(label, i, results, bad);
  }
  const t = report(label);
  assert.deepEqual(bad, [], `${bad.length} failed saves`);
  // Both saves plan the same pages up front, so neither ever has to give up a late lock.
  assert.equal(t[409] ?? 0, 0, 'no 409 when every page is known up front');
}

test('lock order: concurrent saves on two rows linked by a two-way relation (two databases) never deadlock', async () => {
  await raceLinkedSaves('two-db', false);
});

test('lock order: concurrent saves on two rows linked by a two-way self-relation never deadlock', async () => {
  await raceLinkedSaves('self', true);
});

test('lock order: row update races duplicate, title rename and delete of the linked row', async () => {
  const p = await setup('mixed');
  const a = await ok('POST', `/databases/${p.dbA.id}/rows`, { title: 'a' });
  let b = await ok('POST', `/databases/${p.dbB.id}/rows`, { title: 'b' });
  await ok('PATCH', `/rows/${a.id}`, { values: { [p.rel]: [b.id] } });
  const bad: string[] = [];
  const copies: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const kind = i % 3;
    // In a delete round a links to nothing new: linking a row that a concurrent delete removed is a 400 by design.
    const update = call('PATCH', `/rows/${a.id}`, { values: { [p.rel]: i % 2 && kind !== 2 ? [b.id] : [], [p.textA]: `a${i}` } });
    const updateB = call('PATCH', `/rows/${b.id}`, { values: { [p.back]: i % 2 ? [] : [a.id], [p.textB]: `b${i}` } });
    let other: Promise<{ status: number; body: any }>;
    if (kind === 0) other = call('POST', `/rows/${b.id}/duplicate`);
    else if (kind === 1) other = call('PATCH', `/pages/${b.id}`, { title: `b renamed ${i}` });
    else other = call('DELETE', `/rows/${b.id}`);
    const results = await Promise.all([update, updateB, other]);
    check(`mixed/${['duplicate', 'rename', 'delete'][kind]}`, i, results, bad);
    if (kind === 0 && results[2].status < 300) copies.push(results[2].body.id);
    if (kind === 2) {
      b = await ok('POST', `/databases/${p.dbB.id}/rows`, { title: 'b' });
      await ok('PATCH', `/rows/${a.id}`, { values: { [p.rel]: [b.id] } });
    }
  }
  report('mixed');
  assert.deepEqual(bad, [], `${bad.length} failed saves`);
  assert.ok(copies.length > 0, 'at least one duplicate went through');
});

test('lock order: row saves race body edits, reorder, bulk edit, import, views, columns and the database name', async () => {
  const p = await setup('wide');
  const a = await ok('POST', `/databases/${p.dbA.id}/rows`, { title: 'a' });
  const b = await ok('POST', `/databases/${p.dbB.id}/rows`, { title: 'b' });
  const b2 = await ok('POST', `/databases/${p.dbB.id}/rows`, { title: 'b2' });
  await ok('PATCH', `/rows/${a.id}`, { values: { [p.rel]: [b.id, b2.id] } });
  const body = await ok('POST', '/blocks', { pageId: b.id, type: 'doc', content: JSON.stringify({ type: 'doc', content: [] }) });
  const view = (await ok('GET', `/databases/${p.dbB.id}/views`))[0];
  const titleB = p.dbB.properties[0].id;
  const bad: string[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const para = { type: 'paragraph', content: [{ type: 'text', text: `body ${i}` }] };
    const ops = [
      call('PATCH', `/rows/${a.id}`, { values: { [p.rel]: i % 2 ? [b.id, b2.id] : [b2.id], [p.textA]: `a${i}` } }),
      call('PATCH', `/rows/${b2.id}`, { values: { [p.back]: i % 2 ? [] : [a.id], [p.textB]: `b2 ${i}` } }),
      call('PATCH', `/blocks/${body.id}`, { content: JSON.stringify({ type: 'doc', content: [para] }), force: true }),
    ];
    switch (i % 6) {
      case 0: ops.push(call('POST', `/databases/${p.dbB.id}/rows/reorder`, { orderedIds: i % 12 ? [b.id, b2.id] : [b2.id, b.id] })); break;
      case 1: ops.push(call('PATCH', `/databases/${p.dbB.id}/rows/bulk`, { pageIds: [b.id, b2.id], values: { [p.textB]: `bulk ${i}` } })); break;
      case 2: ops.push(call('POST', `/databases/${p.dbB.id}/import.csv`, { csv: `Name\nimported ${i}`, mapping: { Name: titleB } })); break;
      case 3: ops.push(call('PATCH', `/views/${view.id}`, { name: `View ${i}` })); break;
      case 4: ops.push(call('POST', `/databases/${p.dbB.id}/properties`, { name: `F${i}`, type: 'formula', config: { expression: 'prop("Name")' } })); break;
      default: ops.push(call('PATCH', `/databases/${p.dbB.id}`, { name: `wide B ${i}` }));
    }
    check(`wide/${i % 6}`, i, await Promise.all(ops), bad);
  }
  report('wide');
  assert.deepEqual(bad, [], `${bad.length} failed saves`);
});

// ---------------------------------------------------------------------------
// The lock helper itself (page-locks.ts and lock_pages_for_write)
// ---------------------------------------------------------------------------

function superConfig(): pg.ClientConfig {
  if (!process.env.DATABASE_URL) return { host: '/tmp', user: process.env.USER, database: 'notion_test' };
  return { connectionString: process.env.DATABASE_URL };
}

const byteSort = (ids: string[]) => [...ids].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));

test('lock helper: a page below the highest one held is taken with NOWAIT and a busy one answers 409', async () => {
  const db = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: 'nowait' });
  const pages = await Promise.all([1, 2, 3].map((n) => ok('POST', '/pages', { workspaceId: owner.ws, title: `p${n}` })));
  const [low, mid, high] = byteSort(pages.map((p) => p.id));
  const admin = new pg.Client(superConfig());
  await admin.connect();
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE', [low]);
    // In order (above everything held) the helper waits like any lock; below, a free page is still taken.
    await withIdentity(owner.userId, async (tx) => {
      await ensurePagesLocked(tx, owner.ws, [high]);
      await ensurePagesLocked(tx, owner.ws, [mid]);
      await ensurePagesLocked(tx, owner.ws, [high, mid]); // all held: no query
      await ensureDatabaseHostsLocked(tx, owner.ws, [db.id]);
    });
    // Below the highest held and busy: refused at once, nothing waited for.
    await assert.rejects(
      withIdentity(owner.userId, async (tx) => {
        await ensurePagesLocked(tx, owner.ws, [high]);
        await ensurePagesLocked(tx, owner.ws, [low]);
      }),
      (e: unknown) => e instanceof PageLockConflictError && (e as PageLockConflictError).statusCode === 409,
    );
  } finally {
    await admin.query('ROLLBACK');
    await admin.end();
  }
});

test('lock helper: pages of a workspace the caller does not belong to are never locked', async () => {
  const reg = await app.inject({
    method: 'POST', url: '/auth/register',
    payload: { email: `lockorder-out-${Date.now().toString(36)}@example.com`, password: 'password123', name: 'Outsider' },
  });
  const outsider = JSON.parse(reg.body) as { user: { id: string } };
  const page = await ok('POST', '/pages', { workspaceId: owner.ws, title: 'not yours' });
  const admin = new pg.Client(superConfig());
  await admin.connect();
  try {
    await withIdentity(outsider.user.id, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ locked: string[] }>>`
        SELECT public.lock_pages_for_write(${owner.ws}, ${[page.id]}::text[], '{}'::text[], NULL::text) AS locked`;
      assert.deepEqual(rows[0].locked, []);
      await ensurePagesLocked(tx, owner.ws, [page.id]);
      // The outsider's open transaction holds nothing: another session takes the page without waiting.
      const r = await admin.query('SELECT id FROM pages WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [page.id]);
      assert.equal(r.rowCount, 1);
    });
  } finally {
    await admin.end();
  }
});

// ---------------------------------------------------------------------------
// The lock path never reaches a page the caller may not write (review of d3e14b9, HIGH): a member or a
// guest who cannot see a private page or a database learns nothing from the lock path (same answer as an id that
// does not exist) and takes no lock on it.
// ---------------------------------------------------------------------------

async function registerUser(label: string): Promise<{ userId: string; token: string; email: string }> {
  const email = `lockorder-${label}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: label } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  return { userId: body.user.id, token: body.accessToken, email };
}

interface Hidden { page: string; db: Json; rows: string[]; visibleDb: Json; rel: string; visibleRow: string }
interface Callers { member: { userId: string; token: string }; guest: { userId: string; token: string } }

let hiddenSetup: Promise<{ hidden: Hidden; callers: Callers }> | null = null;

// The owner's private page and a database whose page and rows are private to the owner; a workspace database
// (visible to the member) whose relation points at the hidden database; an editor member and a guest.
function hiddenFixture() {
  hiddenSetup ??= (async () => {
    const page = (await ok('POST', '/pages', { workspaceId: owner.ws, title: 'private page' })).id as string;
    const db = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: 'private db' });
    const rows = [
      (await ok('POST', `/databases/${db.id}/rows`, { title: 'hidden 1' })).id as string,
      (await ok('POST', `/databases/${db.id}/rows`, { title: 'hidden 2' })).id as string,
    ];
    const visibleDb = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: 'shared db' });
    const rel = (await ok('POST', `/databases/${visibleDb.id}/properties`, {
      name: 'To private', type: 'relation', config: { targetDatabaseId: db.id, limit: 'many' },
    })).id as string;
    const visibleRow = (await ok('POST', `/databases/${visibleDb.id}/rows`, { title: 'shared row' })).id as string;

    const member = await registerUser('member');
    const inv = await call('POST', '/invites', { workspaceId: owner.ws, email: member.email, role: 'editor' });
    assert.equal(inv.status, 200, JSON.stringify(inv.body));
    const acc = await app.inject({
      method: 'POST', url: '/invites/accept', headers: { authorization: `Bearer ${member.token}` }, payload: { token: await mailedInviteToken({ id: (inv.body as { id: string }).id }) },
    });
    assert.equal(acc.statusCode, 200, acc.body);
    const guest = await registerUser('guest');

    const admin = new pg.Client(superConfig());
    await admin.connect();
    try {
      await admin.query(
        `UPDATE pages SET visibility = 'private', created_by = $1, teamspace_id = NULL WHERE id = $2 OR id = $3 OR database_id = $4`,
        [owner.userId, page, db.pageId, db.id],
      );
      await admin.query('INSERT INTO workspace_guests (workspace_id, user_id) VALUES ($1, $2)', [owner.ws, guest.userId]);
    } finally {
      await admin.end();
    }
    return { hidden: { page, db, rows, visibleDb, rel, visibleRow }, callers: { member, guest } };
  })();
  return hiddenSetup;
}

const lockCall = (tx: any, ws: string, ids: string[], dbIds: string[], after: string | null) =>
  tx.$queryRaw`SELECT public.lock_pages_for_write(${ws}, ${ids}::text[], ${dbIds}::text[], ${after}::text) AS locked`
    .then((r: Array<{ locked: string[] | null }>) => r[0].locked);

for (const who of ['member', 'guest'] as const) {
  test(`lock path (SQL): a ${who} without access learns nothing about a private page or database and locks none of it`, async () => {
    const { hidden, callers } = await hiddenFixture();
    const caller = callers[who];
    const hiddenIds = [hidden.page, hidden.db.pageId, ...hidden.rows];
    const fakeIds = hiddenIds.map(() => randomUUID());
    const fakeDb = randomUUID();
    const holder = new pg.Client(superConfig());
    const checker = new pg.Client(superConfig());
    await holder.connect();
    await checker.connect();
    try {
      // 1) Nobody else holds anything: the answer for the hidden ids equals the answer for ids that do not exist,
      //    and the caller's still-open transaction holds no lock on any hidden page.
      await withIdentity(caller.userId, async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '2s'`);
        for (const after of [null, '1~'] as const) {
          const real = await lockCall(tx, owner.ws, hiddenIds, [hidden.db.id], after);
          const fake = await lockCall(tx, owner.ws, fakeIds, [fakeDb], after);
          assert.deepEqual(real, fake, `answer for hidden ids (after=${after})`);
          assert.deepEqual(real, []);
        }
        await ensurePagesLocked(tx, owner.ws, hiddenIds, [hidden.db.id]);
        await checker.query('BEGIN');
        await checker.query(`SET LOCAL lock_timeout = '300ms'`);
        const r = await checker.query('UPDATE pages SET title = title WHERE id = ANY($1::text[])', [hiddenIds]);
        assert.equal(r.rowCount, hiddenIds.length, 'owner-side write went through without waiting');
        await checker.query('ROLLBACK');
      });

      // 2) The owner holds the hidden pages: the caller neither waits (blocking or NOWAIT) nor gets a different
      //    answer (a NULL "busy" would tell it the page exists and is being written).
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM pages WHERE id = ANY($1::text[]) FOR NO KEY UPDATE', [hiddenIds]);
      await withIdentity(caller.userId, async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '300ms'`);
        for (const after of [null, '0', '1~'] as const) {
          const real = await lockCall(tx, owner.ws, hiddenIds, [hidden.db.id], after);
          const fake = await lockCall(tx, owner.ws, fakeIds, [fakeDb], after);
          assert.deepEqual(real, fake, `answer for busy hidden ids (after=${after})`);
        }
      });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await checker.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await checker.end();
    }
  });
}

test('lock path (API): a save naming a hidden row neither waits on it nor answers differently from an unknown id', async () => {
  const { hidden, callers } = await hiddenFixture();
  const as = (token: string) => async (method: Method, url: string, payload?: Json) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.body };
  };
  const member = as(callers.member.token);
  const guest = as(callers.guest.token);
  const fake = randomUUID();
  const holder = new pg.Client(superConfig());
  await holder.connect();
  try {
    // The owner is mid-write on the hidden rows and their database page.
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM pages WHERE id = ANY($1::text[]) FOR NO KEY UPDATE', [
      [hidden.db.pageId, hidden.page, ...hidden.rows],
    ]);
    const timed = async <T>(p: Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error('the request waited on a lock of a page it cannot see')), 3000);
      });
      try {
        return await Promise.race([p, timeout]);
      } finally {
        clearTimeout(timer);
      }
    };
    const strip = (r: { status: number; body: string }, id: string) => ({ status: r.status, body: r.body.split(id).join('<id>') });
    for (const [label, send] of [['member', member], ['guest', guest]] as const) {
      const cases: Array<[Method, (id: string) => string, (id: string) => Json | undefined]> = [
        ['PATCH', () => `/rows/${hidden.visibleRow}`, (id) => ({ values: { [hidden.rel]: [id] } })],
        ['PATCH', (id) => `/rows/${id}`, () => ({ title: 'x' })],
        ['DELETE', (id) => `/rows/${id}`, () => undefined],
        ['POST', (id) => `/rows/${id}/duplicate`, () => undefined],
        ['PATCH', (id) => `/pages/${id}`, () => ({ title: 'x' })],
      ];
      for (const [method, url, payload] of cases) {
        for (const target of [hidden.rows[0], hidden.page]) {
          const real = await timed(send(method, url(target), payload(target)));
          const other = await timed(send(method, url(fake), payload(fake)));
          assert.deepEqual(strip(real, target), strip(other, fake), `${label} ${method} ${url('<id>')}`);
        }
      }
    }
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    await holder.end();
  }
});

// ---------------------------------------------------------------------------
// Reads made again after the lock, and writers reached only by a large rollup
// ---------------------------------------------------------------------------

test('lock order: a row deleted while its duplicate waits for the lock answers 404; DELETE /rows on a plain page is 404', async () => {
  const db = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: 'dup gone' });
  const row = await ok('POST', `/databases/${db.id}/rows`, { title: 'soon gone' });
  const admin = new pg.Client(superConfig());
  await admin.connect();
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM pages WHERE id = $1 FOR NO KEY UPDATE', [db.pageId]);
    await admin.query('DELETE FROM pages WHERE id = $1', [row.id]);
    const dup = call('POST', `/rows/${row.id}/duplicate`);
    await new Promise((r) => setTimeout(r, 300)); // the duplicate has read the row and now waits for the page
    await admin.query('COMMIT');
    assert.equal((await dup).status, 404);
  } finally {
    await admin.end();
  }
  const plain = await ok('POST', '/pages', { workspaceId: owner.ws, title: 'not a row' });
  assert.equal((await call('DELETE', `/rows/${plain.id}`)).status, 404);
});

test('lock order: a change that marks a big rollup formula stale locks the source database page first', async () => {
  const target = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: 'rollup target' });
  const source = await ok('POST', `/workspaces/${owner.ws}/databases`, { name: 'rollup source' });
  const t = await ok('POST', `/databases/${target.id}/rows`, { title: 't' });
  const rel = await ok('POST', `/databases/${source.id}/properties`, {
    name: 'Rel', type: 'relation', config: { targetDatabaseId: target.id, limit: 'many' },
  });
  await ok('POST', `/databases/${source.id}/properties`, {
    name: 'Cnt', type: 'rollup', config: { relationPropertyId: rel.id, targetPropertyId: null, fn: 'count' },
  });
  const formula = await ok('POST', `/databases/${source.id}/properties`, {
    name: 'F', type: 'formula', config: { expression: 'prop("Cnt") + 1' },
  });
  const csv = ['Name', ...Array.from({ length: 501 }, (_, i) => `r${i}`)].join('\n');
  await ok('POST', `/databases/${source.id}/import.csv`, { csv, mapping: { Name: source.properties[0].id } });
  const admin = new pg.Client(superConfig());
  await admin.connect();
  try {
    await admin.query(
      `INSERT INTO database_row_values (page_id, property_id, workspace_id, value, updated_at)
       SELECT p.id, $2, p.workspace_id, jsonb_build_array($3::text), now() FROM pages p WHERE p.database_id = $1`,
      [source.id, rel.id, t.id],
    );
    await ok('PATCH', `/rows/${t.id}`, { title: 't renamed' });
    const cfg = await admin.query('SELECT config FROM database_properties WHERE id = $1', [formula.id]);
    assert.equal(cfg.rows[0].config.stale, true);
  } finally {
    await admin.end();
  }
});
