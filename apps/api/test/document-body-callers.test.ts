// The routes that take a whole page check their caller twice: before they read the body and, with requireAuth, after it.
// Every caller they refuse gets the answer that every other route gives, and no limit counts a request twice.

import { randomUUID } from 'node:crypto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { verifyAccessToken, signAccessToken } from '../src/auth/tokens.ts';
import { closeDatabasePools } from '../src/db.ts';
import { resetBadTokenLimiter } from '../src/tokens/auth.ts';
import { addMember, type Actor, auth, createPage, paragraph, registerActor, SUPER_CFG, writeDoc } from './guests-helpers.ts';

let app: ReturnType<typeof buildApp>;
let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  await app.ready();
});

beforeEach(() => resetBadTokenLimiter());

after(async () => {
  resetBadTokenLimiter();
  await app?.close();
  await superC?.end();
  await closeDatabasePools();
});

const document = paragraph('words');
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
type Headers = Record<string, string>;

/** Somebody with a page, its block and an API token. */
async function somebody(label: string): Promise<{ who: Actor; page: string; block: string; key: string; keyId: string }> {
  const who = await registerActor(app, label);
  const page = await createPage(app, who, 'P');
  const { id: block } = await writeDoc(app, who, page, document);
  const made = await app.inject({
    method: 'POST',
    url: `/workspaces/${who.workspaceId}/tokens`,
    headers: auth(who.token),
    payload: { name: 'job', scopes: ['pages:read', 'pages:write', 'blocks:read', 'blocks:write', 'databases:read', 'databases:write'] },
  });
  assert.ok(made.statusCode < 300, made.body);
  const { token, id } = made.json();
  return { who, page, block, key: token, keyId: id };
}

/** What the routes for the app answer: POST /blocks, PATCH /blocks/:id and, to compare, one that takes no whole page. */
async function app3(of: { page: string; block: string }, headers: Headers): Promise<string[]> {
  const content = JSON.stringify(document);
  const answers = [
    await app.inject({ method: 'POST', url: '/blocks', headers, payload: { pageId: of.page, type: 'paragraph', content } }),
    await app.inject({ method: 'PATCH', url: `/blocks/${of.block}`, headers, payload: { content } }),
    await app.inject({ method: 'PATCH', url: `/pages/${of.page}`, headers, payload: { title: 'T' } }),
  ];
  return answers.map((a) => (a.statusCode < 300 ? 'ok' : `${a.statusCode} ${a.body}`));
}

/** The same for programs: PUT and PATCH of a page's content, a new row, a suggestion, and one that takes no whole page. */
async function v1(of: { page: string }, headers: Headers): Promise<string[]> {
  const answers = [
    await app.inject({ method: 'PUT', url: `/v1/pages/${of.page}/content`, headers, payload: { document } }),
    await app.inject({ method: 'PATCH', url: `/v1/pages/${of.page}/content`, headers, payload: { op: 'insert_after', content: document.content } }),
    await app.inject({ method: 'POST', url: '/v1/databases/none/rows', headers, payload: { values: {} } }),
    await app.inject({ method: 'POST', url: `/v1/pages/${of.page}/suggestions`, headers, payload: { document } }),
    await app.inject({ method: 'PATCH', url: `/v1/pages/${of.page}`, headers, payload: { title: 'T' } }),
  ];
  return answers.map((a) => (a.statusCode < 300 ? 'ok' : `${a.statusCode} ${a.json().error.code}: ${a.json().error.message}`));
}

const all = (count: number, answer: string) => Array.from({ length: count }, () => answer);

test('a session: each way of not being signed in is refused as on every other route', async () => {
  const me = await somebody('caller');
  const claims = verifyAccessToken(me.who.token);
  const unauthorized = all(3, '401 {"error":"unauthorized"}');
  assert.deepEqual(await app3(me, bearer(me.who.token)), all(3, 'ok'));
  assert.deepEqual(await app3(me, {}), unauthorized, 'missing');
  assert.deepEqual(await app3(me, { authorization: 'Basic abc' }), unauthorized, 'another kind');
  assert.deepEqual(await app3(me, bearer('nonsense')), unauthorized, 'bad');
  assert.deepEqual(await app3(me, bearer(signAccessToken(claims, -1))), unauthorized, 'expired');
  assert.deepEqual(await app3(me, bearer(signAccessToken({ ...claims, cv: claims.cv + 1 }, 60))), unauthorized, 'from before a new password');
  assert.deepEqual(await app3(me, bearer(signAccessToken({ ...claims, sid: randomUUID() }, 60))), unauthorized, 'signed out');
  assert.deepEqual(await app3(me, bearer(signAccessToken({ ...claims, resetPending: true }, 60))), all(3, '403 {"error":"PASSWORD_RESET_REQUIRED"}'), 'reset pending');
  assert.deepEqual(await app3(me, bearer(me.key)), all(3, '403 {"error":"api tokens are only valid on /v1 endpoints"}'), 'an API token');
  await superC.query('UPDATE users SET disabled_at = now() WHERE id = $1', [me.who.userId]);
  assert.deepEqual(await app3(me, bearer(me.who.token)), unauthorized, 'disabled');
});

test('an API token: each kind that is not valid is refused as on every other route', async () => {
  const me = await somebody('program');
  const invalid = all(5, '401 invalid_token: Invalid API token.');
  const set = (column: string, value: string) => superC.query(`UPDATE api_tokens SET ${column} = ${value} WHERE id = $1`, [me.keyId]);
  const answers = await v1(me, bearer(me.key));
  assert.deepEqual(answers.filter((a) => a.startsWith('401') || a.startsWith('429')), [], `valid: ${answers}`);
  assert.deepEqual(await v1(me, {}), invalid, 'missing');
  assert.deepEqual(await v1(me, bearer(`${me.key}x`)), invalid, 'bad');
  assert.deepEqual(await v1(me, bearer(me.who.token)), invalid, 'a session');
  resetBadTokenLimiter();
  await set('expires_at', "now() - interval '1 minute'");
  assert.deepEqual(await v1(me, bearer(me.key)), invalid, 'expired');
  await set('expires_at', 'NULL');
  await set('revoked_at', 'now()');
  assert.deepEqual(await v1(me, bearer(me.key)), invalid, 'revoked');
  await set('revoked_at', 'NULL');
  resetBadTokenLimiter();
  await superC.query('UPDATE users SET disabled_at = now() WHERE id = $1', [me.who.userId]);
  assert.deepEqual(await v1(me, bearer(me.key)), invalid, 'disabled');
});

test('a connection: each kind that may not work any more is refused as on every other route', async () => {
  process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(32).toString('base64'); // connections need one
  const me = await somebody('owner');
  const admin = await registerActor(app, 'admin');
  await addMember(app, me.who, admin, 'admin');
  const page = await createPage(app, me.who, 'P', { visibility: 'workspace' });
  const made = await app.inject({
    method: 'POST',
    url: `/workspaces/${me.who.workspaceId}/connections`,
    headers: auth(admin.token),
    payload: { name: 'bot', kind: 'custom', level: 'edit' },
  });
  assert.equal(made.statusCode, 201, made.body);
  const { id, token } = made.json();
  const set = (column: string, value: string) => superC.query(`UPDATE connections SET ${column} = ${value} WHERE id = $1`, [id]);
  const membership = (sql: string) => superC.query(sql, [me.who.workspaceId, admin.userId]);
  const dead = all(5, '401 invalid_token: Connection is disabled or revoked.');

  const answers = await v1({ page }, bearer(token));
  assert.deepEqual(answers.filter((a) => a.startsWith('401') || a.startsWith('403')), [], `valid: ${answers}`);
  await set('enabled', 'false');
  assert.deepEqual(await v1({ page }, bearer(token)), dead, 'disabled');
  assert.deepEqual(await app3(me, bearer(token)), all(3, '403 {"error":"api tokens are only valid on /v1 endpoints"}'), 'and only there');
  await set('enabled', 'true');
  await set('revoked_at', 'now()');
  assert.deepEqual(await v1({ page }, bearer(token)), dead, 'revoked');
  await set('revoked_at', 'NULL');
  await membership("UPDATE workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2");
  assert.deepEqual(await v1({ page }, bearer(token)), all(5, '403 creator_access_lost: Connection creator no longer has access.'), 'its maker is no admin any more');
  await membership('DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2');
  assert.deepEqual(await v1({ page }, bearer(token)), all(5, '401 invalid_token: Connection creator no longer has access.'), 'its maker has left');
});

for (const [kind, token] of [['a bad API token', 'jotbury_pat_nonsense'], ['a session', 'nonsense']] as const) {
  test(`${kind} counts once as a wrong attempt: 20 are answered, the next is asked to wait`, async () => {
    const send = () => app.inject({ method: 'PUT', url: '/v1/pages/none/content', headers: bearer(token), payload: { document } });
    for (let i = 1; i <= 20; i++) assert.equal((await send()).statusCode, 401, `attempt ${i}`);
    const refused = await send();
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.json().error.code, 'rate_limited');
    assert.ok(Number(refused.headers['retry-after']) > 0);
  });
}

test('a request counts once against the limit of its token and of its address', async () => {
  const me = await somebody('limits');
  const limited = buildApp({ rateLimitMax: 3 });
  try {
    const put = () => limited.inject({ method: 'PUT', url: `/v1/pages/${me.page}/content`, headers: bearer(me.key), payload: { document } });
    const patch = () => limited.inject({ method: 'PATCH', url: `/blocks/${me.block}`, headers: auth(me.who.token), payload: { content: JSON.stringify(document) } });
    for (const send of [put, patch]) {
      const answers = [];
      for (let i = 0; i < 4; i++) answers.push((await send()).statusCode);
      assert.deepEqual(answers, [200, 200, 200, 429]);
    }
  } finally {
    await limited.close();
  }
});
