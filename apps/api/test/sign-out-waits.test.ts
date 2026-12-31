// "Log out" in the web app stores the last words first. So that the session also ends when the browser is killed meanwhile,
// the server is told at the click: POST /auth/logout with `inMs`. Found in review on 2026-12-23: Chrome, killed 300 ms after
// the click, had written nothing to the disk, and whoever started it again was still signed in, 5 of 5.

import { test, before, after, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { MAX_SIGN_OUT_WAIT_MS } from '../src/auth/sign-out.ts';
import { hashRefreshToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { type Actor, type App, auth, createPage, paragraph, registerActor, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

interface Session {
  accessToken: string;
  refreshToken: string;
}

let app: App;
let baseUrl = '';
let db: pg.Client;

before(async () => {
  app = buildApp();
  baseUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  db = new pg.Client(SUPER_CFG);
  await db.connect();
});

after(async () => {
  await app?.close();
  await db?.end();
});

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function signIn(actor: Actor): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: actor.email, password: 'password123' } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

const ask = (session: { refreshToken: string }, body: object = {}, requestId: string = randomUUID(), to: App = app) =>
  to.inject({ method: 'POST', url: '/auth/logout', headers: { 'x-request-id': requestId }, payload: { refreshToken: session.refreshToken, ...body } });

const refresh = (session: Session) => app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: session.refreshToken } });

const me = async (session: Session) => (await app.inject({ method: 'GET', url: '/auth/me', headers: auth(session.accessToken) })).statusCode;

async function entries(...requestIds: string[]): Promise<Array<{ action: string; created_at: Date }>> {
  const res = await db.query(`SELECT action, created_at AT TIME ZONE 'UTC' AS created_at FROM audit_log WHERE request_id = ANY($1)`, [requestIds]);
  return res.rows;
}

/** The timers that a sign-out has set, and those that were taken back. */
function timers(t: TestContext) {
  const set = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  return {
    of: (ms: number) => set.mock.calls.filter((call) => call.arguments[1] === ms).map((call) => call.result),
    cleared: (timer: unknown) => cleared.mock.calls.some((call) => call.arguments[0] === timer),
  };
}

test('until the time is over the session works as before, and after it not at all, also when it was renewed meanwhile', async () => {
  const actor = await registerActor(app, 'waits');
  const pageId = await createPage(app, actor, 'Open while signing out');
  const session = await signIn(actor);
  const other = await signIn(actor);
  const editor = await connectEditor(baseUrl, session.accessToken, pageId);
  const elsewhere = await connectEditor(baseUrl, other.accessToken, pageId);
  const clicked = Date.now();
  const click = randomUUID();
  const res = await ask(session, { inMs: 1_500 }, click);
  assert.deepEqual([res.statusCode, res.json()], [200, { ok: true }]);

  editor.type('typed after the click');
  await until('the edit arrives', () => elsewhere.text().includes('typed after the click'));
  assert.equal(await me(session), 200);
  const renewed = await refresh(session);
  assert.equal(renewed.statusCode, 200);
  assert.equal(await me(renewed.json()), 200);
  const page = await createPage(app, { ...actor, token: renewed.json().accessToken } as Actor, 'Saved while signing out');
  await writeDoc(app, { ...actor, token: renewed.json().accessToken } as Actor, page, paragraph('saved'));
  assert.ok(Date.now() - clicked < 1_500, 'this machine was too slow for the test');

  assert.equal(await editor.closeCode, 4003);
  const closed = Date.now() - clicked;
  assert.ok(closed >= 1_500 && closed < 2_500, `closed at once and not at the next look at who may write: ${closed} ms`);
  assert.deepEqual([await me(session), await me(renewed.json())], [401, 401]);
  assert.equal((await refresh(renewed.json())).statusCode, 401);
  const save = await app.inject({ method: 'PATCH', url: `/pages/${page}`, headers: auth(renewed.json().accessToken), payload: { title: 'too late' } });
  assert.equal(save.statusCode, 401);

  // The same person on another computer goes on.
  assert.equal(await me(other), 200);
  assert.equal(elsewhere.ws.readyState, 1);
  elsewhere.ws.close();

  const [entry, ...more] = await entries(click);
  assert.deepEqual([entry.action, more], ['auth.logout', []]);
  assert.ok(entry.created_at.getTime() - clicked < 1_000, 'the time of the click');
});

test('however often it is asked for, one end waits, it is never put off, and the log has one entry', async (t) => {
  const session = await signIn(await registerActor(app, 'often'));
  const set = timers(t);
  const ids = Array.from({ length: 12 }, () => randomUUID());
  const start = Date.now();
  await Promise.all(ids.slice(0, 10).map((id) => ask(session, { inMs: 1_001 }, id)));
  assert.equal(set.of(1_001).length, 1);
  await ask(session, { inMs: 4_999 }, ids[10]);
  assert.equal(set.of(4_999).length, 0);
  await until('the session is over', async () => (await me(session)) === 401);
  assert.ok(Date.now() - start < 4_000);
  // The browser is there after all and says it as well, or it is started again and finds its note.
  assert.equal((await ask(session, {}, ids[11])).statusCode, 200);
  assert.equal((await ask(session, { inMs: 1_002 })).statusCode, 200);
  assert.equal(set.of(1_002).length, 0);
  assert.equal((await entries(...ids)).length, 1);
});

test('the words are stored before the time is over: the ordinary sign-out ends it at once and nothing waits any more', async (t) => {
  const session = await signIn(await registerActor(app, 'earlier'));
  const set = timers(t);
  const [click, end] = [randomUUID(), randomUUID()];
  await ask(session, { inMs: 4_998 }, click);
  assert.equal(await me(session), 200);
  assert.deepEqual(set.of(4_998).map((timer) => timer?.hasRef()), [false], 'it does not keep a server that stops from ending');
  await ask(session, {}, end);
  assert.equal(await me(session), 401);
  assert.equal(set.of(4_998).length, 1);
  assert.ok(set.cleared(set.of(4_998)[0]));
  assert.equal((await entries(click)).length, 1);
  assert.equal((await entries(end)).length, 0);
});

test('an unknown token gets the same answer, and nothing waits for it', async (t) => {
  const session = await signIn(await registerActor(app, 'unknown'));
  const set = timers(t);
  const unknown = { refreshToken: randomBytes(32).toString('hex') };
  const answers = [await ask(unknown), await ask(unknown, { inMs: 4_997 }), await ask(session, { inMs: 4_996 }), await ask(session)];
  const seen = answers.map((res) => {
    const { date: _date, 'x-request-id': _id, ...headers } = res.headers;
    return JSON.stringify([res.statusCode, res.body, headers]);
  });
  assert.equal(new Set(seen).size, 1, seen.join('\n'));
  assert.deepEqual([set.of(4_997).length, set.of(4_996).length], [0, 1]);
});

test('a token from before there were sessions is ended at once', async (t) => {
  const actor = await registerActor(app, 'before');
  const refreshToken = randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at) SELECT $1, id, $2, now() + interval '1 day' FROM users WHERE email = $3`,
    [randomUUID(), hashRefreshToken(refreshToken), actor.email],
  );
  const set = timers(t);
  assert.equal((await ask({ refreshToken }, { inMs: 4_995 })).statusCode, 200);
  assert.equal(set.of(4_995).length, 0);
  assert.equal((await refresh({ refreshToken, accessToken: '' })).statusCode, 401);
});

test('whoever signs in again before the time is over stays signed in, the same person or another', async () => {
  const [first, second] = [await registerActor(app, 'again'), await registerActor(app, 'again-other')];
  const session = await signIn(first);
  await ask(session, { inMs: 700 });
  const next = [await signIn(first), await signIn(second)];
  await until('the session is over', async () => (await me(session)) === 401);
  await later(300);
  assert.deepEqual(await Promise.all(next.map(me)), [200, 200]);
  assert.deepEqual((await Promise.all(next.map(refresh))).map((res) => res.statusCode), [200, 200]);
});

/** The database refuses to end this one session. The returned function makes it work again. */
async function breakEnd(session: Session): Promise<() => Promise<unknown>> {
  const name = `no_end_${randomUUID().replaceAll('-', '')}`;
  const { sid } = verifyAccessToken(session.accessToken);
  assert.match(String(sid), /^[0-9a-f-]{36}$/);
  await db.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the database is away'; END $$`);
  await db.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON refresh_tokens FOR EACH ROW WHEN (OLD.session_id = '${sid}') EXECUTE FUNCTION ${name}()`);
  const repair = () => db.query(`DROP FUNCTION IF EXISTS ${name} CASCADE`);
  repairs.push(repair);
  return repair;
}
const repairs: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const repair of repairs.splice(0)) await repair();
});

test('the database is away when the time is over: it is tried until it works, with one line in the log and no token in it', async (t) => {
  const session = await signIn(await registerActor(app, 'away'));
  const repair = await breakEnd(session);
  const log = t.mock.method(console, 'error', () => {});
  const lost: unknown[] = [];
  const onLost = (reason: unknown) => void lost.push(reason);
  process.on('unhandledRejection', onLost);
  t.after(() => process.off('unhandledRejection', onLost));
  const set = timers(t);
  await ask(session, { inMs: 50 });
  await until('two tries have failed', () => set.of(2_000).length === 2);
  assert.equal(await me(session), 200);
  await repair();
  await until('the session is over', async () => (await me(session)) === 401);
  const lines = log.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('sign-out'));
  assert.equal(lines.length, 1, lines.join('\n'));
  for (const secret of [session.refreshToken, hashRefreshToken(session.refreshToken)]) assert.ok(!lines[0].includes(secret.slice(0, 12)));
  assert.deepEqual(lost, []);
});

test('a sign-out at once that fails leaves the one that waits', async () => {
  const session = await signIn(await registerActor(app, 'both'));
  await ask(session, { inMs: 1_000 });
  const repair = await breakEnd(session);
  assert.equal((await ask(session)).statusCode, 500);
  await repair();
  assert.equal(await me(session), 200);
  await until('the session is over', async () => (await me(session)) === 401);
});

test('the server stops: what waits is done before it is closed, and one that fails does not hold up the stop', async (t) => {
  const own = buildApp();
  const [session, broken] = [await signIn(await registerActor(app, 'stop')), await signIn(await registerActor(app, 'stop-broken'))];
  for (const each of [session, broken]) assert.equal((await ask(each, { inMs: MAX_SIGN_OUT_WAIT_MS }, randomUUID(), own)).statusCode, 200);
  await breakEnd(broken);
  t.mock.method(console, 'error', () => {});
  const start = Date.now();
  await own.close();
  assert.deepEqual([await me(session), await me(broken)], [401, 200]);
  assert.ok(Date.now() - start < 2_000);
});

test('a time that the web app never asks for is refused, and the session goes on', async () => {
  const session = await signIn(await registerActor(app, 'times'));
  for (const inMs of [MAX_SIGN_OUT_WAIT_MS + 1, -1, 1.5, '3000', null, true, [3_000]]) {
    assert.equal((await ask(session, { inMs })).statusCode, 400, JSON.stringify(inMs));
  }
  assert.equal(await me(session), 200);
  assert.equal((await ask(session, { inMs: 0 })).statusCode, 200);
  assert.equal(await me(session), 401);
});

test('the limit of the route counts it like any other sign-out', async (t) => {
  const limited = buildApp({ rateLimitMax: 1_000 });
  t.after(() => limited.close());
  const unknown = { refreshToken: randomBytes(32).toString('hex') };
  const codes: number[] = [];
  for (let i = 0; i < 61; i++) codes.push((await ask(unknown, i % 2 ? { inMs: 3_000 } : {}, randomUUID(), limited)).statusCode);
  assert.deepEqual([codes.slice(0, 60).every((code) => code === 200), codes[60]], [true, 429]);
});
