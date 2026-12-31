// An office: thirty people behind one address start Jotbury in the same minute, with empty caches, and click through pages.
// The requests are those that the web app sent when it was measured in a real browser (22 December 2026).

import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { buildApp } from '../src/app.ts';
import { verifyAccessToken } from '../src/auth/tokens.ts';
import { closeDatabasePools } from '../src/db.ts';
import { auth, createPage, uniq, type Actor } from './guests-helpers.ts';

const PEOPLE = 30;
const CLICKS = 5;
const FILES = ['index.js', 'index.css', 'inter.woff2', 'noto.woff2'];
const PAGE = 1 + FILES.length;
const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'jotbury-office-'));
let app: ReturnType<typeof buildApp>; // without limits, to prepare

interface Person extends Actor {
  refresh: string;
  page: string;
}
let office: Person[];

before(async () => {
  fs.writeFileSync(path.join(dist, 'index.html'), 'the app');
  fs.mkdirSync(path.join(dist, 'assets'));
  for (const name of FILES) fs.writeFileSync(path.join(dist, 'assets', name), name);
  process.env.WEB_DIST = dist;
  app = buildApp();
  office = [];
  for (let i = 0; i < PEOPLE; i++) {
    const email = `office-${uniq()}@example.com`;
    const reg = await app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'password123', name: 'Ann' } });
    assert.equal(reg.statusCode, 200, reg.body);
    const { accessToken, refreshToken, user } = reg.json() as { accessToken: string; refreshToken: string; user: { id: string } };
    const [workspace] = (await app.inject({ url: '/workspaces', headers: auth(accessToken) })).json() as { id: string }[];
    const who = { userId: user.id, email, name: 'Ann', token: accessToken, refresh: refreshToken, workspaceId: workspace.id };
    office.push({ ...who, page: await createPage(app, who, 'Page') });
  }
});
after(async () => {
  await app?.close();
  await closeDatabasePools();
  delete process.env.WEB_DIST;
  fs.rmSync(dist, { recursive: true, force: true });
});

/** A server with the limits of production, on which all requests come from one address, within one and the same second. */
function jotbury(t: TestContext) {
  const server = buildApp({ rateLimitMax: 300 });
  t.after(() => server.close());
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const refused: string[] = [];
  const ask = async (url: string, token?: string, payload?: object) => {
    const headers = { 'cf-connecting-ip': '192.0.2.10', ...(token && auth(token)) };
    const answer = await server.inject({ method: payload ? 'POST' : 'GET', url, headers, ...(payload && { payload }) });
    if (answer.statusCode === 429) refused.push(url);
    return answer;
  };
  const load = async (who: Person) => {
    assert.equal((await ask(`/page/${who.page}`)).body, 'the app');
    for (const name of FILES) assert.equal((await ask(`/assets/${name}`)).body, name);
  };
  const openPage = async ({ page, workspaceId }: Person, token: string) => {
    const reads = ['blocks', 'ancestors', 'backlinks', 'comments'].map((what) => `/api/pages/${page}/${what}`);
    for (const url of [...reads, ...Array(6).fill(`/api/pages/${page}`), ...Array(4).fill(`/api/workspaces/${workspaceId}/members`)]) {
      const answer = await ask(url, token);
      assert.ok([200, 429].includes(answer.statusCode), `${url}: ${answer.body}`);
    }
    await ask(`/api/pages/${page}/visit`, token, {});
    const { ticket } = (await ask('/api/collab/ticket', token, { pageId: page })).json() as { ticket?: string };
    if (!ticket) return;
    const protocol = { 'cf-connecting-ip': '192.0.2.10', 'sec-websocket-protocol': `jotbury.collab.v1, ticket.${ticket}` };
    if ((await server.inject({ url: `/api/collab/${page}`, headers: protocol })).statusCode === 429) refused.push('live editing');
  };
  const start = async (who: Person, token: string) => {
    const lists = ['teamspaces', 'databases', 'favorites', 'recent'].map((what) => `/api/workspaces/${who.workspaceId}/${what}`);
    for (const url of ['/api/auth/me', '/api/auth/me', '/api/notifications', '/api/workspaces', `/api/pages?workspaceId=${who.workspaceId}`, ...lists]) {
      const answer = await ask(url, token);
      assert.ok([200, 429].includes(answer.statusCode), `${url}: ${answer.body}`);
    }
    await openPage(who, token);
  };
  /** How many requests somebody without a sign-in, at the same address, still gets answered. */
  const stranger = async () => {
    let n = 0;
    while (n < 400 && (await ask('/api/workspaces')).statusCode !== 429) n++;
    return n;
  };
  return { ask, load, start, openPage, stranger, refused };
}

test('thirty people start Jotbury and click through pages: nobody is refused, and a stranger there is stopped where he was', async (t) => {
  const { load, start, openPage, stranger, refused } = jotbury(t);
  await Promise.all(office.map(async (who) => {
    await load(who);
    await start(who, who.token);
    for (let i = 0; i < CLICKS; i++) await openPage(who, who.token);
  }));
  assert.deepEqual(refused.slice(0, 3), []);
  assert.equal(await stranger(), 300 - PEOPLE * PAGE); // the page and its files are asked for without a sign-in
});

test('in the morning every sign-in has run out: thirty people renew it, and nobody is refused', async (t) => {
  const { ask, load, start, stranger, refused } = jotbury(t);
  await Promise.all(office.map(async (who) => {
    const { exp: _exp, iat: _iat, ...claims } = verifyAccessToken(who.token) as unknown as Record<string, unknown>;
    const old = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }, 'test-only-secret-not-for-production');
    await load(who);
    for (const url of ['/api/auth/me', `/api/pages/${who.page}/blocks`]) assert.equal((await ask(url, old)).statusCode, 401);
    const renewal = await ask('/api/auth/refresh', undefined, { refreshToken: who.refresh });
    await start(who, (renewal.json() as { accessToken: string }).accessToken);
  }));
  assert.deepEqual(refused.slice(0, 3), []);
  assert.equal(await stranger(), 300 - PEOPLE * (PAGE + 2)); // and two requests each with the sign-in that has run out
});
