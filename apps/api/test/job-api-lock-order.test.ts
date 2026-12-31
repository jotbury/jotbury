// Job API routes under the global page lock order (page-locks.ts, 2026-12-17). The public API writers added for the
// Notion job moves (partial body edit, row create with a body, property rename, expectedVersion row update, idempotent
// page create under a row) race the web app's saves of two rows linked by a two-way relation. Every outcome a user can
// see from an ordinary race (200/201/204/404/409) is accepted; a 500 (Postgres 40P01 deadlock) never is.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';

type App = ReturnType<typeof buildApp>;
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ROUNDS = Number(process.env.JOB_API_LOCK_ROUNDS ?? 40);
const ALLOWED = new Set([200, 201, 204, 404, 409]);

let app: App;
let jwt: string;
let token: string;
let ws: string;

async function call(method: Method, url: string, bearer: string, payload?: unknown, headers: Json = {}) {
  const res = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload === undefined ? {} : { payload: payload as Json }),
  });
  const isJson = (res.headers['content-type'] ?? '').toString().includes('json');
  return { status: res.statusCode, body: (isJson ? JSON.parse(res.body) : res.body) as Json };
}
async function ok(method: Method, url: string, bearer: string, payload?: unknown) {
  const res = await call(method, url, bearer, payload);
  assert.ok(res.status === 200 || res.status === 201, `${method} ${url}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

before(async () => {
  app = buildApp();
  await app.ready();
  const email = `jobapi-lock-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}@example.com`;
  const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Job lock' } });
  assert.equal(reg.statusCode, 200, reg.body);
  jwt = (JSON.parse(reg.body) as { accessToken: string }).accessToken;
  ws = (await ok('GET', '/workspaces', jwt))[0].id;
  const scopes = ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'];
  token = (await ok('POST', `/workspaces/${ws}/tokens`, jwt, { name: 'job lock order', scopes })).token;
});

after(async () => {
  resetBadTokenLimiter();
  await app?.close();
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

test('job API lock order: PATCH content, row create with a body, rename, expectedVersion and page create race linked-row saves without a 500', async () => {
  // Two databases joined by a two-way relation (Rel on A, Back on B), each with a text column, created through /v1.
  const dbA = (await call('POST', '/v1/databases', token, { name: 'Race A' })).body.database;
  const dbB = (await call('POST', '/v1/databases', token, { name: 'Race B' })).body.database;
  const rel = await ok('POST', `/databases/${dbA.id}/properties`, jwt, {
    name: 'Rel', type: 'relation', config: { targetDatabaseId: dbB.id, limit: 'many' }, createBack: true, backName: 'Back',
  });
  const back = (rel.backPropertyId ?? rel.config?.backPropertyId) as string;
  assert.ok(back, `back property id in ${JSON.stringify(rel)}`);
  const textA = (await ok('POST', `/databases/${dbA.id}/properties`, jwt, { name: 'NoteA', type: 'text' })).id as string;
  const textB = (await ok('POST', `/databases/${dbB.id}/properties`, jwt, { name: 'NoteB', type: 'text' })).id as string;

  const a = await ok('POST', `/databases/${dbA.id}/rows`, jwt, { title: 'a' });
  const b = await ok('POST', `/databases/${dbB.id}/rows`, jwt, { title: 'b' });
  await ok('PATCH', `/rows/${a.id}`, jwt, { values: { [rel.id]: [b.id] } });
  const seed = { type: 'doc', content: [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Log' }] }] };
  assert.equal((await call('PUT', `/v1/pages/${b.id}/content`, token, { document: seed })).status, 200);

  const tally: Record<string, number> = {};
  const bad: string[] = [];
  const names = ['save a', 'save b', 'patch content b', 'create row in B linked to a', 'rename B column', 'expectedVersion a', 'page under b'];
  for (let i = 0; i < ROUNDS; i++) {
    const link = i % 3 !== 2;
    const version = (await ok('GET', `/v1/rows/${a.id}`, token)).row.version as number;
    const para = { type: 'paragraph', content: [{ type: 'text', text: `line ${i}` }] };
    // Built lazily and started in a rotated order, so every writer is sometimes the first to reach the database.
    const ops: Array<() => ReturnType<typeof call>> = [
      () => call('PATCH', `/rows/${a.id}`, jwt, { values: { [rel.id]: link ? [b.id] : [], [textA]: `a${i}` } }),
      () => call('PATCH', `/rows/${b.id}`, jwt, { values: { [back]: link ? [a.id] : [], [textB]: `b${i}` } }),
      () => call('PATCH', `/v1/pages/${b.id}/content`, token, { op: 'insert_after', afterHeading: { text: 'Log' }, content: [para] }),
      () => call('POST', `/v1/databases/${dbB.id}/rows`, token, { title: `c${i}`, values: { [back]: [a.id] }, document: { type: 'doc', content: [para] } }),
      () => call('PATCH', `/v1/databases/${dbB.id}/properties/${textB}`, token, { name: `NoteB ${i}` }),
      () => call('PATCH', `/v1/rows/${a.id}`, token, { values: { [rel.id]: i % 2 ? [b.id] : [], [textA]: `v${i}` }, expectedVersion: version }),
      () => call('POST', '/v1/pages', token, { title: `child ${i}`, parentId: b.id }, { 'Idempotency-Key': `child-${i}` }),
    ];
    const started = new Map<number, ReturnType<typeof call>>();
    // Even rounds: the conditional write starts first with a short head start (it makes more reads before its
    // transaction than the others), so it often holds row a's page lock while the other writers queue behind it and
    // the 200 path is raced too. Odd rounds: every writer starts at once, in a rotated order.
    const order = ops.map((_, j) => (i + j) % ops.length);
    if (i % 2 === 0) order.sort((x, y) => (x === 5 ? -1 : y === 5 ? 1 : 0));
    for (const k of order) {
      started.set(k, ops[k]());
      if (k === 5 && i % 2 === 0) await new Promise((r) => setTimeout(r, 8));
    }
    const results = await Promise.all(ops.map((_, k) => started.get(k)!));
    results.forEach((r, k) => {
      const key = `${names[k]}:${r.status}`;
      tally[key] = (tally[key] ?? 0) + 1;
      if (!ALLOWED.has(r.status)) bad.push(`round ${i} ${names[k]}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    });
  }
  console.log(`job-api lock order (${ROUNDS} rounds): ${JSON.stringify(tally)}`);
  assert.deepEqual(bad, [], `${bad.length} failed requests`);

  // Every request whose route does not refuse on purpose went through: the race cost nothing but expectedVersion 409s.
  for (const k of [0, 1, 2, 3, 4, 6]) assert.equal(tally[`${names[k]}:${k === 3 || k === 6 ? 201 : 200}`], ROUNDS, names[k]);
  const conditional = (tally[`${names[5]}:200`] ?? 0) + (tally[`${names[5]}:409`] ?? 0);
  assert.equal(conditional, ROUNDS, 'expectedVersion answers 200 or 409 only');

  // The body edits all landed: 40 inserted lines under the heading, none lost to a concurrent save.
  const blocks = (await ok('GET', `/v1/pages/${b.id}/blocks`, token)).items as Json[];
  const docBlock = JSON.parse(blocks.find((x) => x.type === 'doc')!.content as string) as Json;
  assert.equal((docBlock.content as Json[]).length, ROUNDS + 1);
});
