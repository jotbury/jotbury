// Whose requests are counted together: each signed-in person for themselves, however many share the address of an office,
// and everybody else by address. Only a sign-in with our signature that has not ended names a person.

import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { buildApp } from '../src/app.ts';
import { signAccessToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { closeAllCollabRooms } from '../src/collab/rooms.ts';
import { createCollabTicket } from '../src/collab/tickets.ts';
import { appAuthPrisma, closeDatabasePools } from '../src/db.ts';
import { askedSignIns } from '../src/rate-limit.ts';
import { type Actor, auth, createPage, registerActor } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

const GENERAL = 6; // requests a minute, instead of 300
let app: ReturnType<typeof buildApp>; // without limits, to prepare
let limited: ReturnType<typeof buildApp>;
let ann: Actor;

before(async () => {
  app = buildApp();
  limited = buildApp({ rateLimitMax: GENERAL });
  await limited.ready();
  ann = await registerActor(app, 'limit-ann');
});
after(async () => {
  await closeAllCollabRooms();
  await app?.close();
  await limited?.close();
  await closeDatabasePools();
});

/** An address nobody has used yet: 198.18.0.0/15 is there for tests. */
let addresses = 0;
const address = () => `198.18.${Math.floor(++addresses / 250)}.${addresses % 250}`;

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
interface From {
  at: string;
  as?: string | null; // an access token
  headers?: Record<string, string>;
}
const send = (from: From, url = '/workspaces', method: Method = 'GET') =>
  limited.inject({
    method,
    url,
    headers: { 'cf-connecting-ip': from.at, ...(from.as && auth(from.as)), ...from.headers },
    ...(method === 'GET' ? {} : { payload: {} }),
  });

/** How many of `tries` requests get past the limits. */
async function served(tries: number, from: From, url?: string, method?: Method): Promise<number> {
  let n = 0;
  for (let i = 0; i < tries; i++) if ((await send(from, url, method)).statusCode !== 429) n++;
  return n;
}
const anotherSecond = () => new Promise((r) => setTimeout(r, 1100));
/** The account signs in once more: an access token, and how to sign that one out. */
async function signInAgain(who: Actor) {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: who.email, password: 'password123' } });
  assert.equal(res.statusCode, 200, res.body);
  const { accessToken, refreshToken } = res.json() as { accessToken: string; refreshToken: string };
  return { token: accessToken, signOut: () => app.inject({ method: 'POST', url: '/auth/logout', payload: { refreshToken } }) };
}

/** Puts something in the place of the question whether an account is still there, until the test ends. */
function lookUpAccount(t: TestContext, instead: (ask: () => Promise<unknown>) => Promise<unknown>): void {
  const users = appAuthPrisma.user as unknown as { findUnique: (args: object) => Promise<unknown> };
  const real = users.findUnique;
  users.findUnique = (args) => instead(() => real(args));
  t.after(() => void (users.findUnique = real));
}

test('people at one address have a count each, and the strangers there have theirs', async () => {
  const office = address();
  for (const label of ['one', 'two', 'three']) {
    const { token } = await registerActor(app, `office-${label}`);
    assert.equal(await served(GENERAL + 2, { at: office, as: token }), GENERAL, label);
  }
  assert.equal(await served(GENERAL + 2, { at: office }), GENERAL, 'strangers');
  assert.equal(await served(1, { at: address() }), 1, 'a stranger elsewhere');
});

test('a person has one count: at every address, in every sign-in, at /x and at /api/x', async () => {
  const who = await registerActor(app, 'everywhere');
  const phone = await signInAgain(who);
  const tablet = await signInAgain(who);
  assert.equal(await served(2, { at: address(), as: who.token }), 2);
  assert.equal(await served(2, { at: address(), as: phone.token }, '/api/workspaces'), 2);
  assert.equal(await served(3, { at: address(), as: tablet.token }, '/notifications'), GENERAL - 4);
  assert.equal(await served(1, { at: address(), as: who.token }), 0);
});

/** Sign-ins that are none, or none any more: how to come by one for this person. */
const NO_SIGN_IN: [string, (who: Actor) => Promise<From['headers']> | From['headers']][] = [
  ['none', () => ({})],
  ['a word', () => auth('word')],
  ['one signed with another secret', (who) => auth(jwt.sign({ ...claims(who), sub: who.userId }, 'another-secret', { expiresIn: 900 }))],
  ['one without a signature', (who) => auth(jwt.sign({ ...claims(who), sub: who.userId }, '', { algorithm: 'none', expiresIn: 900 }))],
  ['a changed one', (who) => {
    const [head, , signature] = ann.token.split('.');
    return auth([head, who.token.split('.')[1], signature].join('.'));
  }],
  ['an expired one', (who) => auth(signAccessToken(claims(who), -1))],
  ['one of nobody', (who) => auth(signAccessToken({ ...claims(who), sub: randomUUID() }, 900))],
  ['one from before the password was changed', (who) => auth(signAccessToken({ ...claims(who), cv: claims(who).cv - 1 }, 900))],
  ['a connection token', () => auth(`jotbury_pat_${'a'.repeat(43)}`)],
  ['a ticket that was never given out', () => ({ 'sec-websocket-protocol': `jotbury.collab.v1, ticket.${'a'.repeat(43)}` })],
  ['one that was signed out', async (who) => {
    const { token, signOut } = await signInAgain(who);
    await signOut();
    return auth(token);
  }],
];
const claims = (who: Actor) => verifyAccessToken(who.token);

for (const [what, make] of NO_SIGN_IN) {
  test(`a sign-in that is none (${what}) counts for its address, not for the person it names`, async () => {
    const who = await registerActor(app, 'named');
    const headers = await make(who);
    const at = address();
    assert.equal(await served(GENERAL + 1, { at, headers }), GENERAL);
    assert.equal(await served(1, { at }), 0, 'the strangers of that address have used up theirs');
    assert.equal(await served(1, { at: address(), headers }), 1, 'elsewhere it counts elsewhere');
    assert.equal(await served(GENERAL + 1, { at, as: who.token }), GENERAL, 'the person has lost nothing');
  });
}

for (const [what, end] of [
  ['signed out', (_who: Actor, signOut: () => Promise<unknown>) => signOut()],
  ['disabled', (who: Actor) => appAuthPrisma.user.update({ where: { id: who.userId }, data: { disabledAt: new Date() } })],
] as const) {
  test(`a second after a person was ${what} the sign-in counts for its address`, async () => {
    const who = await registerActor(app, 'ended');
    const { token, signOut } = await signInAgain(who);
    assert.equal(await served(1, { at: address(), as: token }), 1);
    await end(who, signOut);
    await anotherSecond();
    const at = address();
    assert.equal(await served(GENERAL + 1, { at, as: token }), GENERAL);
    assert.equal(await served(1, { at }), 0);
  });
}

test('a flood with one sign-in asks the database once a second, and nothing is remembered for longer', async (t) => {
  await anotherSecond();
  const who = await registerActor(app, 'flood');
  const phone = await signInAgain(who);
  let questions = 0;
  lookUpAccount(t, (ask) => (questions++, ask()));
  const at = address();
  await served(GENERAL, { at, as: who.token });
  const before = questions;
  await Promise.all(Array.from({ length: 50 }, () => send({ at, as: who.token })));
  assert.ok(questions - before <= 1, `${questions - before} questions for 50 refused requests`);
  assert.equal(askedSignIns(), 1);
  await anotherSecond();
  await send({ at, as: phone.token });
  assert.equal(askedSignIns(), 1, 'the first sign-in is forgotten');
});

test('a sign-in that ends between two requests is refused at the second one, however soon it comes', async () => {
  const from = address();
  const { token, signOut } = await signInAgain(await registerActor(app, 'between'));
  assert.equal((await send({ at: from, as: token })).statusCode, 200);
  await signOut();
  assert.equal((await send({ at: from, as: token })).statusCode, 401);
});

test('the limit and the route ask about a sign-in together, once for each request', async (t) => {
  const { token } = await registerActor(app, 'together');
  let questions = 0;
  lookUpAccount(t, (ask) => (questions++, ask()));
  for (const request of [1, 2]) {
    assert.equal((await send({ at: address(), as: token })).statusCode, 200);
    assert.equal(questions, request);
  }
});

test('a sign-in that ends while the body of its request is on the way is refused', async (t) => {
  const who = await registerActor(app, 'slow-body');
  const { token, signOut } = await signInAgain(who);
  const url = new URL(await limited.listen({ port: 0, host: '127.0.0.1' }));
  const body = JSON.stringify({ workspaceId: who.workspaceId, title: 'Too late' });
  let asked = false;
  lookUpAccount(t, (ask) => ((asked = true), ask()));
  const slow = http.request(url, {
    method: 'POST',
    path: '/pages',
    headers: { ...auth(token), 'content-type': 'application/json', 'content-length': body.length },
  });
  const status = new Promise((done, failed) => slow.on('response', (res) => done(res.resume().statusCode)).on('error', failed));
  slow.write(body.slice(0, 5));
  await until('the limit asks', () => asked);
  await anotherSecond(); // and has its answer
  await signOut();
  slow.end(body.slice(5));
  assert.equal(await status, 401);
});

test('while the database does not answer, a request counts for its address and fails as before', async (t) => {
  const who = await registerActor(app, 'no-database');
  lookUpAccount(t, () => Promise.reject(new Error('no database')));
  const at = address();
  assert.equal((await send({ at, as: who.token })).statusCode, 500);
  assert.equal(await served(GENERAL, { at }), GENERAL - 1);
});

test('strangers of one /64 have one count, and the header counts only when it comes from the tunnel', async () => {
  const mine = '2001:db8:aa:1';
  let n = 0;
  for (let i = 0; i < GENERAL; i++) assert.equal(await served(1, { at: `${mine}:${(++n).toString(16)}::1` }), 1);
  assert.equal(await served(1, { at: `${mine}::9` }), 0);
  assert.equal(await served(1, { at: '2001:db8:aa:2::1' }), 1);
  // Somebody who reaches the port without the tunnel and writes the header themselves.
  const direct = (at: string) => limited.inject({ url: '/workspaces', remoteAddress: '203.0.113.9', headers: { 'cf-connecting-ip': at } });
  for (let i = 0; i < GENERAL; i++) assert.notEqual((await direct(address())).statusCode, 429);
  assert.equal((await direct(address())).statusCode, 429);
});

test('nobody uses up the count of a person by writing it into the address', async () => {
  const who = await registerActor(app, 'written');
  for (const at of [`person ${who.userId}`, who.userId]) await served(GENERAL + 1, { at });
  assert.equal(await served(GENERAL, { at: address(), as: who.token }), GENERAL);
});

const id = randomUUID();
const OWN_LIMITS: [Method, string, number][] = [
  ['POST', '/collab/ticket', 60],
  ['GET', `/pages/${id}/backlinks`, 60],
  ['POST', `/databases/${id}/footers`, 60],
  ['PATCH', `/databases/${id}/rows/bulk`, 30],
  ['POST', `/rows/${id}/duplicate`, 60],
  ['POST', `/databases/${id}/import.csv`, 20],
  ['POST', '/link-preview', 20],
  ['POST', `/pages/${id}/images`, 30],
  ['POST', `/pages/${id}/images/from-url`, 20],
  ['POST', `/pages/${id}/files`, 30],
  ['POST', `/notifications/${id}/accept`, 30],
  ['POST', `/notifications/${id}/decline`, 30],
  ['GET', '/admin/accounts', 30],
  ['POST', `/admin/accounts/${id}/disable`, 30],
  ['POST', `/admin/accounts/${id}/enable`, 30],
  ['POST', `/admin/accounts/${id}/clear-lockout`, 30],
  ['DELETE', `/admin/accounts/${id}`, 30],
];
for (const [method, url, max] of OWN_LIMITS) {
  test(`${method} ${url.replace(id, ':id')}: ${max} a minute for each person, at /x and /api/x together, and for the strangers of an address`, async () => {
    const at = address();
    const [one, two] = [await registerActor(app, 'own-one'), await registerActor(app, 'own-two')];
    assert.equal(await served(max - 1, { at, as: one.token }, url, method), max - 1);
    assert.equal(await served(2, { at, as: one.token }, `/api${url}`, method), 1);
    assert.equal(await served(1, { at, as: two.token }, url, method), 1, 'somebody else in the office');
    assert.equal(await served(max + 1, { at }, url, method), max, 'strangers, who are refused before anything is looked up');
  });
}

test('the assistant: 30 a minute for each person, all its routes together', async () => {
  const at = address();
  const [one, two] = [await registerActor(app, 'ai-one'), await registerActor(app, 'ai-two')];
  const routes = ['/ai/generate', '/ai/ask-workspace', '/ai/transform'];
  for (const url of routes) assert.equal(await served(10, { at, as: one.token }, url, 'POST'), 10);
  for (const url of routes) assert.equal(await served(1, { at, as: one.token }, `/api${url}`, 'POST'), 0);
  assert.equal(await served(1, { at, as: two.token }, routes[0], 'POST'), 1);
});

for (const [method, url, max] of [
  ['POST', '/auth/login', 30],
  ['POST', '/auth/register', 30],
  ['POST', '/auth/change-password', 30],
  ['POST', '/auth/accept-invite', 30],
  ['POST', '/auth/refresh', 30],
  ['POST', '/auth/logout', 60],
  ['GET', '/invites/not-an-invite/preview', 30],
  ['GET', '/invites/not-an-invite/for-me', 30],
  ['GET', `/share/${'a'.repeat(32)}`, 30],
  ['GET', `/p/${'a'.repeat(32)}`, 30],
  ['GET', `/p/${'a'.repeat(32)}/images/${id}`, 30],
  ['GET', `/p/${'a'.repeat(32)}/files/${id}`, 30],
  ['GET', `/p/${'a'.repeat(32)}/files/${id}/meta`, 30],
  ['POST', '/client-errors', 10],
] as const) {
  test(`${method} ${url.replace(id, ':id')}: ${max} a minute for an address, at /x and /api/x together, whoever is signed in`, async () => {
    const at = address();
    assert.equal(await served(max - 1, { at }, url, method), max - 1);
    assert.equal(await served(1, { at, as: ann.token }, url, method), 1);
    assert.equal(await served(1, { at, as: ann.token }, `/api${url}`, method), 0);
    assert.equal(await served(1, { at }, `/api${url}`, method), 0);
  });
}

for (const [i, [url, max]] of ([['/auth/refresh', 30], ['/auth/logout', 60]] as const).entries()) {
  test(`${url} from a /64: ${4 * max} a minute, whichever of its addresses they come from`, async () => {
    const net = `2001:db8:bb:${i + 1}`;
    for (let last = 1; last <= 4; last++) assert.equal(await served(max, { at: `${net}::${last}` }, url, 'POST'), max);
    assert.equal(await served(1, { at: `${net}::5` }, url, 'POST'), 0);
  });
}

test('thirty people in one office log out in the same minute, each with the two requests of "Log out": none is refused', async () => {
  const headers = { 'cf-connecting-ip': address() };
  for (let person = 1; person <= 30; person++) {
    const signIn = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: ann.email, password: 'password123' } });
    const { accessToken, refreshToken } = signIn.json() as { accessToken: string; refreshToken: string };
    for (const payload of [{ refreshToken, inMs: 3_000 }, { refreshToken }]) {
      const res = await limited.inject({ method: 'POST', url: '/api/auth/logout', headers, payload });
      assert.equal(res.statusCode, 200, `person ${person}: ${res.body}`);
    }
    assert.equal((await app.inject({ url: '/workspaces', headers: auth(accessToken) })).statusCode, 401);
  }
});

test('a ticket that has run out counts for its address', async (t) => {
  const { ticket } = createCollabTicket(ann.userId, randomUUID(), 0);
  const headers = { 'sec-websocket-protocol': `jotbury.collab.v1, ticket.${ticket}` };
  const [at, later] = [address(), address()];
  await served(GENERAL + 1, { at });
  assert.equal(await served(1, { at, headers }), 1);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
  await served(GENERAL + 1, { at: later });
  assert.equal(await served(1, { at: later, headers }), 0);
});

test('a live editor that connects counts for the person its ticket was given to, and the ticket is still good', async () => {
  const server = buildApp({ rateLimitMax: GENERAL });
  const url = await server.listen({ port: 0, host: '127.0.0.1' });
  try {
    const who = await registerActor(app, 'live');
    const page = await createPage(app, who, 'Live', { visibility: 'workspace' });
    for (let i = 0; i <= GENERAL; i++) await fetch(`${url}/workspaces`); // the strangers here have used up their count
    assert.equal((await fetch(`${url}/workspaces`)).status, 429);
    const editor = await connectEditor(url, who.token, page);
    editor.ws.close();
    await editor.closeCode;
  } finally {
    await server.close();
  }
});

test('jobs on the server itself come without an address: what they do wrong elsewhere does not stop them, or a person, at /v1', async () => {
  const made = await app.inject({
    method: 'POST',
    url: `/workspaces/${ann.workspaceId}/tokens`,
    headers: auth(ann.token),
    payload: { name: 'job', scopes: ['pages:read'] },
  });
  const { token } = made.json() as { token: string };
  const status = async (url: string, as?: string) => (await limited.inject({ url, headers: as ? auth(as) : {} })).statusCode;
  let refused = 0;
  for (let i = 0; i <= GENERAL; i++) if ((await status('/workspaces', token)) === 429) refused++; // a token has no business there
  assert.ok(refused > 0);
  assert.equal(await status('/workspaces'), 429); // it counted for the server's own address, with everybody unknown there
  assert.equal(await status('/v1/pages', token), 200);
  assert.equal(await status('/workspaces', (await registerActor(app, 'limit-local')).token), 200);
});
