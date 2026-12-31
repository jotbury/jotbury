// Row duplicate is a consistent snapshot (review of the job-api integration, 2026-12-17). A duplicate that
// races a save of its source (title, a cell and the page body changed together in ONE transaction) or a delete of the
// source must copy either the whole state before that save or the whole state after it, or answer 404 when the source
// is gone. Never a copy whose title, cells and body come from different versions, and never a partial copy.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { withIdentity } from '../src/middleware/auth.ts';
import { ensurePagesLocked } from '../src/page-locks.ts';

type App = ReturnType<typeof buildApp>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROUNDS = Number(process.env.DUPLICATE_ROUNDS ?? 40);

let app: App;
let jwt: string;
let userId: string;
let ws: string;
let superC: pg.Client;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${jwt}` },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  const isJson = (res.headers['content-type'] ?? '').toString().includes('json');
  return { status: res.statusCode, body: (isJson ? JSON.parse(res.body) : res.body) as Json };
}
async function ok(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const r = await call(method, url, payload);
  assert.ok(r.status === 200 || r.status === 201, `${method} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

before(async () => {
  superC = new pg.Client(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : { host: '/tmp', database: 'notion_test' });
  await superC.connect();
  app = buildApp();
  await app.ready();
  const email = `dupcons-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Dup' } });
  assert.equal(reg.statusCode, 200, reg.body);
  const body = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  jwt = body.accessToken;
  userId = body.user.id;
  ws = (await ok('GET', '/workspaces'))[0].id;
});

after(async () => {
  await app?.close();
  await superC?.end();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

const docOf = (marker: string) => JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: marker }] }] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One save that changes the source's title, its text cell and its body together, following the lock rule. */
async function saveAll(sourceId: string, propId: string, blockId: string, marker: string, holdMs: number) {
  await withIdentity(userId, async (tx) => {
    await ensurePagesLocked(tx, ws, [sourceId]);
    await tx.page.update({ where: { id: sourceId }, data: { title: marker } });
    // Hold the transaction open between the writes, so a duplicate that does not wait reads across the commit.
    await sleep(holdMs);
    await tx.databaseRowValue.update({ where: { pageId_propertyId: { pageId: sourceId, propertyId: propId } }, data: { value: marker } });
    await sleep(holdMs);
    await tx.block.update({ where: { id: blockId }, data: { content: docOf(marker), version: { increment: 1 } } });
  });
}

/** What a copy holds: its title (without the copy suffix), its text cell and its body text. */
async function snapshot(copyId: string, propId: string) {
  const page = await superC.query('SELECT title FROM pages WHERE id = $1', [copyId]);
  const cell = await superC.query('SELECT value FROM database_row_values WHERE page_id = $1 AND property_id = $2', [copyId, propId]);
  const blocks = await superC.query("SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL", [copyId]);
  const body = blocks.rows.map((b) => JSON.parse(b.content as string).content?.[0]?.content?.[0]?.text as string);
  return {
    title: (page.rows[0]?.title as string | undefined)?.replace(/ \(copy\)$/, ''),
    cell: cell.rows[0]?.value as string | undefined,
    body: body.length === 1 ? body[0] : `${body.length} doc blocks`,
  };
}

test('duplicate racing a one-transaction save or a delete of its source copies one whole version or answers 404', async () => {
  const db = await ok('POST', `/workspaces/${ws}/databases`, { name: 'Dup race' });
  const propId = (await ok('POST', `/databases/${db.id}/properties`, { name: 'Note', type: 'text' })).id as string;

  async function newSource(marker: string) {
    const row = await ok('POST', `/databases/${db.id}/rows`, { title: marker, values: { [propId]: marker } });
    const block = await ok('POST', '/blocks', { pageId: row.id, type: 'doc', content: docOf(marker) });
    return { id: row.id as string, blockId: block.id as string };
  }

  let src = await newSource('v0');
  let current = 'v0';
  const bad: string[] = [];
  const tally: Record<string, number> = {};
  const count = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);
  for (let i = 1; i <= ROUNDS; i++) {
    const marker = `v${i}`;
    const deleting = i % 4 === 0;
    const hold = 5 + (i % 5) * 5;
    const writer = deleting
      ? sleep(hold).then(() => call('DELETE', `/rows/${src.id}`))
      : saveAll(src.id, propId, src.blockId, marker, hold).then(() => ({ status: 200, body: {} }));
    // Start the duplicate close to the writer's commit (the save holds its transaction for two pauses of `hold` ms), so
    // a duplicate that does not wait for the save would read some of the source before the commit and some after it.
    await sleep(deleting ? hold - 2 : 2 * hold - 4 + (i % 3) * 2);
    const [dup, w] = await Promise.all([call('POST', `/rows/${src.id}/duplicate`), writer]);
    assert.ok(w.status === 200 || w.status === 204, `writer round ${i}: ${w.status} ${JSON.stringify(w.body)}`);
    if (dup.status === 404) {
      count('404');
      if (!deleting) bad.push(`round ${i}: 404 without a delete`);
    } else if (dup.status === 200 || dup.status === 201) {
      const s = await snapshot(dup.body.id as string, propId);
      const allowed = deleting ? [current] : [current, marker];
      const whole = allowed.find((m) => s.title === m && s.cell === m && s.body === m);
      if (whole) count(whole === current ? 'before' : 'after');
      else bad.push(`round ${i} (${deleting ? 'delete' : 'save'}): mixed or partial copy ${JSON.stringify(s)}, expected one of ${allowed}`);
    } else {
      bad.push(`round ${i}: duplicate answered ${dup.status} ${JSON.stringify(dup.body).slice(0, 200)}`);
    }
    if (deleting) {
      src = await newSource(marker);
    }
    current = marker;
  }
  console.log(`duplicate consistency (${ROUNDS} rounds): ${JSON.stringify(tally)}`);
  assert.deepEqual(bad, [], `${bad.length} inconsistent duplicates`);
});
