// A small JSON body is taken into memory before anything waits for the database (early-body.ts): words are stored although
// their sender is gone at once. Nobody else is let in by it, no answer changes, and nobody can fill the memory with it.

import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { FastifyRequest } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { signAccessToken, verifyAccessToken } from '../src/auth/tokens.ts';
import { closeDatabasePools } from '../src/db.ts';
import { bytesWaiting, MAX_WAITING_BYTES } from '../src/early-body.ts';
import { BODY_LIMIT } from '../src/page-size.ts';
import { type Actor, auth, createPage, paragraph, registerActor, SUPER_CFG, writeDoc } from './guests-helpers.ts';
import { answered, head, sendAndLeave, whole, withoutAnswers } from './helpers/gone.ts';
import { until } from './helpers/live-editor.ts';

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;
/** The bytes this process really holds for what was sent. */
function kept(): number {
  collectGarbage();
  return process.memoryUsage().arrayBuffers;
}

let app: ReturnType<typeof buildApp>; // without request limits
let limited: ReturnType<typeof buildApp>; // with them, as in production
let superC: pg.Client;
let ann: Actor;
/** The last request that reached the parser: whether it got the body from the request itself. */
let own: boolean | null;
const errors: string[] = []; // that ended a request
/** Called with each request before it is parsed. */
let beforeParsing = async (_request: FastifyRequest): Promise<void> => {};
/** Every request, as Node has it, without keeping it. */
let requests: WeakRef<object>[] = [];
const remember = async ({ raw }: FastifyRequest): Promise<void> => void requests.push(new WeakRef(raw));

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
  app = buildApp();
  app.addHook('onRequest', remember);
  app.addHook('preParsing', async (request, _reply, payload) => {
    own = payload === request.raw;
    await beforeParsing(request);
  });
  app.addHook('onError', async (_request, _reply, error) => void errors.push(error.message));
  app.post('/throws', async () => {
    throw new Error('made up');
  });
  app.post('/answers-itself', async (_request, reply) => {
    reply.hijack();
    reply.raw.end('made up');
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  limited = buildApp({ rateLimitMax: 300 });
  await limited.listen({ port: 0, host: '127.0.0.1' });
  ann = await registerActor(app, 'early-ann');
});
beforeEach(() => {
  own = null;
  beforeParsing = async () => {};
});
after(async () => {
  await app?.close();
  await limited?.close();
  await superC?.end();
  await closeDatabasePools();
});

async function make(url: string, payload: object): Promise<any> {
  const res = await app.inject({ method: 'POST', url, headers: auth(ann.token), payload });
  assert.ok(res.statusCode < 300, `${url}: ${res.body}`);
  return res.json();
}
/** A sign-in the limits have not asked the database about yet: they do so once a second for each. */
async function newSignIn(): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: ann.email, password: 'password123' } });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().accessToken;
}
const rows = async (sql: string, ...values: string[]): Promise<number> => (await superC.query(sql, values)).rows.length;
const title = (page: string) => superC.query('SELECT title FROM pages WHERE id = $1', [page]).then(({ rows: [row] }) => row.title as string);
const renaming = async (page: string) => ({ method: 'PATCH', url: `/pages/${page}`, token: await newSignIn() });

async function tableRow(): Promise<{ row: string; column: string }> {
  const db = await make(`/workspaces/${ann.workspaceId}/databases`, { name: 'D' });
  const { id: column } = await make(`/databases/${db.id}/properties`, { name: 'Text', type: 'text' });
  const { pageId, id } = await make(`/databases/${db.id}/rows`, { title: 'R' });
  return { row: pageId ?? id, column };
}

/** Other places that take somebody's words; those that take a whole page are in document-body.test.ts. */
const PLACES: Record<string, () => Promise<{ method: string; url: string; body: object; stored: () => Promise<number> }>> = {
  'a title': async () => {
    const page = await createPage(app, ann, 'P');
    return { method: 'PATCH', url: `/pages/${page}`, body: { title: 'words' }, stored: () => rows(`SELECT 1 FROM pages WHERE id = $1 AND title = 'words'`, page) };
  },
  'the title of a row': async () => {
    const { row } = await tableRow();
    return { method: 'PATCH', url: `/rows/${row}`, body: { title: 'words' }, stored: () => rows(`SELECT 1 FROM pages WHERE id = $1 AND title = 'words'`, row) };
  },
  'a cell': async () => {
    const { row, column } = await tableRow();
    const stored = () => rows(`SELECT 1 FROM database_row_values v WHERE v.property_id = $1 AND to_jsonb(v)::text LIKE '%words%'`, column);
    return { method: 'PATCH', url: `/rows/${row}`, body: { values: { [column]: 'words' } }, stored };
  },
  'a comment': async () => {
    const page = await createPage(app, ann, 'P');
    return { method: 'POST', url: `/pages/${page}/comments`, body: { body: 'words' }, stored: () => rows('SELECT 1 FROM comments WHERE page_id = $1', page) };
  },
};
for (const [what, open] of Object.entries(PLACES)) {
  test(`${what} is stored although its sender was gone before the database said who it was`, async () => {
    for (const how of ['end', 'reset'] as const) {
      const { method, url, body, stored } = await open();
      const token = await newSignIn();
      await withoutAnswers(superC, () => sendAndLeave(limited.server, whole({ method, url, token }, JSON.stringify(body)), how));
      await until(`${how}: it is stored`, async () => (await stored()) === 1);
    }
  });
}

test('a body of exactly 1 MB is stored when its sender is gone', async () => {
  const page = await createPage(app, ann, 'P');
  const { id } = await writeDoc(app, ann, page, paragraph('before'));
  const saving = (text: string) => JSON.stringify({ content: JSON.stringify(paragraph(text)) });
  const body = saving('x'.repeat(BODY_LIMIT - saving('').length));
  assert.equal(body.length, BODY_LIMIT);
  const saver = { method: 'PATCH', url: `/blocks/${id}`, token: await newSignIn() };
  await withoutAnswers(superC, () => sendAndLeave(limited.server, whole(saver, body), 'end'));
  await until('it is stored', async () => (await rows('SELECT 1 FROM blocks WHERE id = $1 AND content LIKE \'%xxx%\'', id)) === 1);
});

test('what has arrived completely survives an error of the connection; what has not is dropped, and the server goes on', async () => {
  const page = await createPage(app, ann, 'P');
  beforeParsing = async ({ raw }) => {
    await until('it is all here', () => raw.readableEnded);
    raw.emit('error', new Error('aborted'));
  };
  const saved = await app.inject({ method: 'PATCH', url: `/pages/${page}`, headers: auth(ann.token), payload: { title: 'kept' } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(await title(page), 'kept');

  // All of the JSON and one byte less than was announced: first while the database is asked, then while the parser reads.
  const body = JSON.stringify({ title: 'too early' });
  const short = head(await renaming(page), `content-length: ${body.length + 1}`) + body;
  await withoutAnswers(superC, () => sendAndLeave(limited.server, short, 'end'));
  await until('nothing is left', () => bytesWaiting() === 0);
  beforeParsing = async () => {};
  errors.length = 0;
  await sendAndLeave(app.server, short, 'end');
  await until('the parser knows', () => errors.includes('aborted'));
  await until('nothing is left', () => bytesWaiting() === 0);
  for (const server of [limited, app]) {
    const next = await server.inject({ method: 'GET', url: `/pages/${page}`, headers: auth(ann.token) });
    assert.equal(next.json().title, 'kept');
  }
});

test('only JSON of an announced length that its route takes, and at most 1 MB of it, is taken in early', async () => {
  const page = await createPage(app, ann, 'P');
  const block = `/blocks/${randomUUID()}`;
  const json = { 'content-type': 'application/json' };
  const cases: [string, boolean, { method: string; url: string; headers: Record<string, string>; bytes: number }][] = [
    ['JSON', true, { method: 'PATCH', url: `/pages/${page}`, headers: json, bytes: 20 }],
    ['JSON, with its character set', true, { method: 'POST', url: '/pages', headers: { 'content-type': 'Application/JSON; charset=utf-8' }, bytes: 20 }],
    ['nothing', true, { method: 'DELETE', url: `/pages/${randomUUID()}`, headers: { ...json, 'content-length': '0' }, bytes: 0 }],
    ['no length', false, { method: 'DELETE', url: `/pages/${randomUUID()}`, headers: json, bytes: 0 }],
    ['1 MB', true, { method: 'PATCH', url: `/pages/${page}`, headers: json, bytes: BODY_LIMIT }],
    ['more', false, { method: 'PATCH', url: `/pages/${page}`, headers: json, bytes: BODY_LIMIT + 1 }],
    ['a whole page of 1 MB', true, { method: 'PATCH', url: block, headers: json, bytes: BODY_LIMIT }],
    ['a larger one', false, { method: 'PATCH', url: block, headers: json, bytes: BODY_LIMIT + 1 }],
    ['the limit of a route', true, { method: 'POST', url: '/client-errors', headers: json, bytes: 8 * 1024 }],
    ['more than that', false, { method: 'POST', url: '/client-errors', headers: json, bytes: 8 * 1024 + 1 }],
    ['pieces', false, { method: 'PATCH', url: `/pages/${page}`, headers: { ...json, 'transfer-encoding': 'chunked' }, bytes: 20 }],
    ['pieces and a length', false, { method: 'PATCH', url: `/pages/${page}`, headers: { ...json, 'transfer-encoding': 'chunked', 'content-length': '20' }, bytes: 20 }],
    ['a file', false, { method: 'POST', url: `/pages/${page}/comments`, headers: { 'content-type': 'multipart/form-data; boundary=x' }, bytes: 20 }],
    ['text', false, { method: 'POST', url: '/pages', headers: { 'content-type': 'text/plain' }, bytes: 20 }],
    ['text of no kind', false, { method: 'POST', url: '/pages', headers: {}, bytes: 20 }],
    ['a question', false, { method: 'GET', url: '/pages', headers: json, bytes: 20 }],
    ['a short question', false, { method: 'HEAD', url: '/health', headers: json, bytes: 20 }],
    ['an address that does not exist', false, { method: 'POST', url: '/nowhere', headers: json, bytes: 20 }],
  ];
  for (const [what, taken, { bytes, headers, ...to }] of cases) {
    own = null;
    await app.inject({ ...to, method: to.method as 'POST', headers: { ...auth(ann.token), ...headers }, payload: 'x'.repeat(bytes) });
    assert.equal(own, !taken, what);
  }
});

/** A connection that stays open. `send` returns the next whole answer. */
function connection(server: http.Server) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ports = new Set<number>();
  const start = (method: string, url: string, token: string | null, bytes: number) => {
    const headers = { 'content-type': 'application/json', 'content-length': bytes, 'cf-connecting-ip': '198.51.100.7', ...(token ? auth(token) : {}) };
    const req = http.request({ agent, port: (server.address() as AddressInfo).port, host: '127.0.0.1', method, path: url, headers });
    const answer = new Promise<number>((resolve, reject) => {
      req.on('error', reject).on('response', (res) => {
        ports.add(res.socket.localPort!);
        res.resume().on('end', () => resolve(res.statusCode!));
      });
    });
    return { req, answer };
  };
  return { start, connections: () => ports.size, close: () => agent.destroy() };
}

test('what a refused request has sent is let go at once, the rest is not kept, and its connection goes on with the next request', async () => {
  const page = await createPage(app, ann, 'P');
  const { id } = await writeDoc(app, ann, page, paragraph('before'));
  const ended = signAccessToken({ ...verifyAccessToken(ann.token), sid: randomUUID() }, 60);
  const small = buildApp({ rateLimitMax: 1 });
  await small.listen({ port: 0, host: '127.0.0.1' });
  const lines = Array.from({ length: 5 }, () => connection(limited.server));
  const line = connection(small.server);
  const before = kept();
  const isLetGo = () => until('nothing is kept', () => bytesWaiting() === 0 && kept() - before < BODY_LIMIT / 2);
  try {
    // Refused after the database was asked: until then it waits here.
    let slow: ReturnType<(typeof line)['start']>[] = [];
    await withoutAnswers(superC, async () => {
      slow = lines.map(({ start }) => start('PATCH', `/blocks/${id}`, ended, BODY_LIMIT));
      for (const { req } of slow) req.write('x'.repeat(600_000));
      await until('it has arrived, and more is counted than its bytes', () => bytesWaiting() > 5 * 600_000);
    });
    // Node's client takes an answer that comes while it is still sending.
    await Promise.all(slow.map(({ req }) => new Promise((resolve) => req.once('response', resolve))));
    await isLetGo();
    for (const { req } of slow) await new Promise((resolve) => req.write('x'.repeat(300_000), resolve));
    await isLetGo();
    for (const { req } of slow) await new Promise<void>((resolve) => req.end('x'.repeat(100_000), () => resolve()));
    assert.deepEqual(await Promise.all(slow.map(({ answer }) => answer)), Array(5).fill(401));
    for (const { start, connections } of lines) {
      const next = start('PATCH', `/pages/${page}`, ann.token, 13);
      next.req.end('{"title":"N"}');
      assert.equal(await next.answer, 200);
      assert.equal(connections(), 1, 'the same connection');
    }

    // Refused by the limit, which knows without the database.
    const first = line.start('POST', '/pages', null, 2);
    first.req.end('{}');
    assert.equal(await first.answer, 401);
    for (let i = 0; i < 3; i++) {
      const { req, answer } = line.start('POST', '/pages', null, BODY_LIMIT);
      req.write('x'.repeat(600_000));
      await new Promise((resolve) => req.once('response', resolve));
      await isLetGo();
      req.end('x'.repeat(400_000));
      assert.equal(await answer, 429);
    }
    assert.equal(line.connections(), 1, 'the same connection');

    // Refused, and gone without having sent the rest.
    const { req, answer } = line.start('POST', '/pages', null, BODY_LIMIT);
    answer.catch(() => {});
    req.write('x'.repeat(600_000));
    await new Promise((resolve) => req.once('response', resolve));
    line.close();
    await isLetGo();
  } finally {
    for (const { close } of [...lines, line]) close();
    await small.close();
  }
});

test('nothing is left of a refused request whose sender leaves without having sent the rest', async () => {
  const small = buildApp({ rateLimitMax: 1 });
  small.addHook('onRequest', remember);
  await small.listen({ port: 0, host: '127.0.0.1' });
  const page = await createPage(app, ann, 'P');
  const { id } = await writeDoc(app, ann, page, paragraph('before'));
  const { token: link } = await make(`/pages/${page}/share`, { permission: 'view' });
  await small.inject({ method: 'GET', url: '/pages' }); // uses up the limit
  const refused: [number, typeof app, string, string][] = [
    [429, small, 'POST', '/pages'],
    [401, app, 'PATCH', `/blocks/${id}`],
    [404, app, 'POST', '/share/unknown/blocks'],
    [403, app, 'POST', `/share/${link}/blocks`],
  ];
  try {
    requests = [];
    for (const [status, { server }, method, url] of refused) {
      for (const how of ['end', 'reset', 'end', 'reset'] as const) {
        const begun = head({ method, url, token: null }, `content-length: ${BODY_LIMIT}`) + 'x'.repeat(10_000);
        await sendAndLeave(server, begun, how, async (socket) => assert.equal(await answered(socket), status));
      }
    }
    assert.equal(bytesWaiting(), 0);
    assert.equal(requests.length, 16);
    await until('nothing of them is held', () => {
      collectGarbage();
      return requests.every((request) => request.deref() === undefined);
    });
  } finally {
    await small.close();
  }
});

test('however a request ends, what waited of it is no longer counted', async () => {
  const page = await createPage(app, ann, 'P');
  const { id } = await writeDoc(app, ann, page, paragraph('before'));
  const [good, rename, block] = ['{"title":"words"}', { method: 'PATCH', url: `/pages/${page}`, token: ann.token }, { method: 'PATCH', url: `/blocks/${id}`, token: null }];
  const post = (url: string) => ({ method: 'POST', url, token: null });
  const part = head(rename, 'content-length: 50') + good;
  const sends = (bytes: string, status: number) => () =>
    sendAndLeave(app.server, bytes, 'end', async (socket) => assert.equal(await answered(socket), status));
  const leaves = (bytes: string, how: 'end' | 'reset') => () => sendAndLeave(app.server, bytes, how);
  const isHere = () => until('it waits here', () => bytesWaiting() > good.length / 2);
  let goesOn = false;
  const isGone = async ({ raw }: FastifyRequest) => {
    await isHere();
    await until('its sender is gone', () => raw.socket.destroyed);
  };
  const ways: Record<string, [(request: FastifyRequest) => Promise<void>, () => Promise<void>]> = {
    'it is stored': [isHere, sends(whole(rename, good), 200)],
    'it is not JSON': [isHere, sends(whole(rename, '{"title":'), 400)],
    'its sender is not known': [isHere, sends(whole(block, good), 401)],
    'something throws before it is read': [() => isHere().then(() => Promise.reject(new Error('made up'))), sends(whole(rename, good), 500)],
    'its route throws': [isHere, sends(whole(post('/throws'), good), 500)],
    'its route answers by itself': [isHere, sends(whole(post('/answers-itself'), good), 200)],
    'its sender is gone before it is read': [isGone, leaves(whole(rename, good), 'end')],
    'the same, by a reset': [isGone, leaves(whole(rename, good), 'reset')],
    'its sender is not known, and gone': [isGone, leaves(whole(block, good), 'end')],
    'its sender is gone too early': [isGone, leaves(part, 'end')],
    'too early, by a reset': [isGone, leaves(part, 'reset')],
    'its sender is gone while it is read': [isHere, () => sendAndLeave(app.server, part, 'end', () => until('it is being read', () => goesOn && bytesWaiting() === 0))],
  };
  for (const [way, [first, send]] of Object.entries(ways)) {
    goesOn = false;
    beforeParsing = async (request) => {
      try {
        await first(request);
      } finally {
        goesOn = true;
      }
    };
    await send();
    await until(`${way}: the server goes on`, () => goesOn);
    await until(`${way}: nothing is counted`, () => bytesWaiting() === 0);
  }
  assert.equal(await title(page), 'words');

  // The server closes while one waits.
  const closing = buildApp();
  let closed: Promise<void> | undefined;
  closing.addHook('preParsing', async () => {
    await isHere();
    closed = Promise.resolve(closing.close());
  });
  await closing.listen({ port: 0, host: '127.0.0.1' });
  await sendAndLeave(closing.server, whole(rename, '{"title":"the last"}'), 'end', async (socket) => assert.equal(await answered(socket), 200));
  await closed;
  assert.equal(await title(page), 'the last');
  assert.equal(bytesWaiting(), 0);
});

test('of a sender who leaves too early nothing is kept, although the request still waits for the database', async () => {
  const almost = head(await renaming(randomUUID()), `content-length: ${BODY_LIMIT}`) + 'x'.repeat(BODY_LIMIT - 1);
  await withoutAnswers(superC, async () => {
    const before = kept();
    for (let i = 0; i < 20; i++) await sendAndLeave(limited.server, almost, 'reset');
    await until('nothing is kept', () => bytesWaiting() === 0 && kept() - before < 3 * BODY_LIMIT);
  });
});

test('of many large bodies at once only so much waits here; the others arrive when they are wanted', async () => {
  const lines = Array.from({ length: 30 }, () => connection(limited.server));
  const body = JSON.stringify({ title: 'x'.repeat(BODY_LIMIT - 12) });
  assert.equal(body.length, BODY_LIMIT);
  const token = await newSignIn();
  const answers: number[] = [];
  let come = 0;
  const count = () => void come++;
  limited.server.on('request', count);
  /** Sends one from each of these lines; returns how much waits here when no more comes. */
  const waitsWith = async (from: number, to: number): Promise<number> => {
    for (const { start } of lines.slice(from, to)) {
      const { req, answer } = start('POST', '/pages', token, BODY_LIMIT);
      req.end(body);
      void answer.then((status) => answers.push(status));
    }
    let [last, same] = [0, 0];
    await until('no more comes', () => {
      same = bytesWaiting() === last ? same + 1 : 0;
      last = bytesWaiting();
      return come === to && same === 10;
    });
    return last;
  };
  try {
    await withoutAnswers(superC, async () => {
      const most = await waitsWith(0, 20);
      assert.ok(most > MAX_WAITING_BYTES && most <= MAX_WAITING_BYTES + 20 * 66_000, `${most} bytes`);
      const more = (await waitsWith(20, 30)) - most;
      assert.ok(more <= 10 * 66_000, `${more} bytes more: no more than the first piece of each`);
    });
    await until('each is answered', () => answers.length === 30);
    assert.deepEqual(answers, Array(30).fill(400)); // no title is that long: each was read whole
    assert.equal(bytesWaiting(), 0);
  } finally {
    limited.server.off('request', count);
    for (const { close } of lines) close();
  }
});
