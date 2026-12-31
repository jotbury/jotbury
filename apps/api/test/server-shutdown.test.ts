// What the server does when it is told to stop (src/server.ts, src/shutdown.ts): the open live-editing rooms are saved,
// then the database pools are closed, then it exits. Before 2026-12-22 only the webhook worker's pool was closed, and a
// single stuck connection or a failing close kept the process alive or crashed it before anything was saved.
//
// The first four tests start the real server as a child process on a free port.

import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { PrismaClient, type Prisma } from '@prisma/client';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as syncProtocol from 'y-protocols/sync';
import { buildApp } from '../src/app.ts';
import { hashRefreshToken } from '../src/auth/tokens.ts';
import { closeAllCollabRooms, MSG_SYNC } from '../src/collab/rooms.ts';
import { appAuthPrisma, appUserPrisma, appWorkerPrisma, closeDatabasePools, closePool } from '../src/db.ts';
import { CLIENT_STALL_MS } from '../src/http-connections.ts';
import { createShutdown, SHUTDOWN_LIMITS, type ShutdownSteps } from '../src/shutdown.ts';
import { type Actor, createPage, registerActor, SUPER_CFG } from './guests-helpers.ts';
import { connectEditor, until } from './helpers/live-editor.ts';

const API_DIR = path.resolve(import.meta.dirname, '..');

let superC: pg.Client;

before(async () => {
  superC = new pg.Client(SUPER_CFG);
  await superC.connect();
});

after(async () => {
  await superC?.end();
  await closeDatabasePools();
});

/** The database address, with the name that `connections` finds its connections by. */
function named(url: string | undefined, role: string, applicationName: string): string {
  const u = new URL(url ?? `postgresql://${role}@127.0.0.1:5432/notion_test`);
  u.searchParams.set('application_name', applicationName);
  return u.toString();
}

/** Open connections by role, of the clients that gave this application_name. */
async function connections(applicationName: string): Promise<Record<string, number>> {
  const res = await superC.query(
    'SELECT usename, count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 GROUP BY 1',
    [applicationName],
  );
  return Object.fromEntries(res.rows.map((r) => [r.usename, r.n]));
}

async function savedText(pageId: string): Promise<string> {
  const res = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc'`, [pageId]);
  return res.rows.map((r) => r.content).join('');
}

/** Two editors of one page, so that what one types is known to have reached the server once the other has it. */
async function openEditors(baseUrl: string, token: string, pageId: string) {
  const writer = await connectEditor(baseUrl, token, pageId);
  const reader = await connectEditor(baseUrl, token, pageId);
  return {
    /** 1006 means that the connection was cut; any other code came with a goodbye. */
    closeCodes: Promise.all([writer.closeCode, reader.closeCode]),
    /** Both computers go to sleep: the connections stay open, and nothing the server sends is answered any more. */
    fallAsleep: () => [writer, reader].forEach((c) => c.ws.pause()),
    async type(text: string): Promise<void> {
      writer.type(text);
      await until('the edit reached the server', () => reader.text().includes(text));
    },
  };
}

interface Server {
  child: ChildProcess;
  url: string;
  applicationName: string;
  output: () => string;
  exited: Promise<{ code: number | null; signal: string | null }>;
}

/** `node src/server.ts` as in production, without the webhook worker (it would send what other tests left queued). */
async function startServer(label: string, nodeArgs: string[] = []): Promise<Server> {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(free));
    });
  });
  const applicationName = `jotbury_shutdown_${label}_${process.pid}`;
  const child = spawn(process.execPath, [...nodeArgs, 'src/server.ts'], {
    cwd: API_DIR,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      PORT: String(port),
      JWT_SECRET: randomBytes(32).toString('hex'),
      APP_DATABASE_URL: named(process.env.APP_DATABASE_URL, 'notion_test_user', applicationName),
      AUTH_DATABASE_URL: named(process.env.AUTH_DATABASE_URL, 'notion_auth_user', applicationName),
    },
  });
  let output = '';
  child.stdout!.on('data', (d) => (output += d));
  child.stderr!.on('data', (d) => (output += d));
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  );
  await until(`the server listens: ${output}`, () => output.includes('jotbury api listening on '));
  return { child, url: `http://127.0.0.1:${port}`, applicationName, output: () => output, exited };
}

/** An account and an empty page made through an app in this process; the password signs in at the child server too. */
async function accountWithPage(label: string): Promise<{ actor: Actor; pageId: string }> {
  const app = buildApp();
  const actor = await registerActor(app, label);
  const pageId = await createPage(app, actor, 'Open at shutdown');
  await app.close();
  return { actor, pageId };
}

async function signIn(server: Server, actor: Actor): Promise<string> {
  const res = await fetch(`${server.url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: actor.email, password: 'password123' }),
  });
  assert.equal(res.status, 200);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

test('SIGTERM: the real server saves what is being typed and closes its database pools before it exits with 0', async () => {
  const { actor, pageId } = await accountWithPage('sigterm');
  const server = await startServer('sigterm', ['--import', path.join(API_DIR, 'test/helpers/hold-exit.mjs')]);
  try {
    const editors = await openEditors(server.url, await signIn(server, actor), pageId);
    await editors.type('typed just before the stop');
    assert.equal(await savedText(pageId), '', 'not saved yet: rooms save a few seconds after the last edit');
    const open = await connections(server.applicationName);
    assert.ok(open.notion_test_user >= 1 && open.notion_auth_user >= 1, JSON.stringify(open));

    const exiting = new Promise<{ exitCode: number }>((resolve) => server.child.once('message', (m) => resolve(m as { exitCode: number })));
    server.child.kill('SIGTERM');
    assert.deepEqual(await exiting, { exitCode: 0 }, server.output());
    assert.match(await savedText(pageId), /typed just before the stop/);
    await until('the pools are closed while the process still exists', async () => {
      assert.equal(server.child.exitCode, null);
      return Object.keys(await connections(server.applicationName)).length === 0;
    });

    server.child.send('go');
    assert.deepEqual(await server.exited, { code: 0, signal: null });
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('SIGTERM while a sign-out waits for the last words: the session is over before the server is', async () => {
  const { actor } = await accountWithPage('sign-out');
  const server = await startServer('sign_out');
  const post = async (route: string, body: object) => {
    const res = await fetch(`${server.url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    return (await res.json()) as { refreshToken: string };
  };
  try {
    const { refreshToken } = await post('/auth/login', { email: actor.email, password: 'password123' });
    await post('/auth/logout', { refreshToken, inMs: 5_000 });
    const live = async () =>
      (await superC.query('SELECT 1 FROM refresh_tokens WHERE token_hash = $1 AND revoked_at IS NULL', [hashRefreshToken(refreshToken)])).rowCount;
    assert.equal(await live(), 1);
    const start = Date.now();
    server.child.kill('SIGTERM');
    assert.deepEqual(await server.exited, { code: 0, signal: null }, server.output());
    assert.ok(Date.now() - start < 4_000, 'the time was not over yet');
    assert.equal(await live(), 0);
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('a second signal neither cuts the first shutdown short nor starts another', async () => {
  const { actor, pageId } = await accountWithPage('twice');
  const server = await startServer('twice');
  try {
    const editors = await openEditors(server.url, await signIn(server, actor), pageId);
    await editors.type('typed before two stops');
    server.child.kill('SIGTERM');
    server.child.kill('SIGINT');
    server.child.kill('SIGTERM');
    assert.deepEqual(await server.exited, { code: 0, signal: null }, server.output());
    assert.match(await savedText(pageId), /typed before two stops/);
    assert.ok(!(await editors.closeCodes).includes(1006), 'the editors were told, not cut off');
    assert.equal(server.output().split('"msg":"shutting down"').length - 1, 1);
    assert.deepEqual(await connections(server.applicationName), {});
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('an editor that is gone without a word does not hold up the stop: its text is saved and the code is 0', async () => {
  const { actor, pageId } = await accountWithPage('asleep');
  const server = await startServer('asleep');
  try {
    const editors = await openEditors(server.url, await signIn(server, actor), pageId);
    await editors.type('typed before the lid was closed');
    editors.fallAsleep();
    const from = Date.now();
    server.child.kill('SIGTERM');
    assert.deepEqual(await server.exited, { code: 0, signal: null }, server.output());
    const took = Date.now() - from;
    assert.ok(took >= CLIENT_STALL_MS - 100, `the editor was given time to answer: ${took} ms`);
    assert.ok(took < SHUTDOWN_LIMITS.closeAppMs, `not held up for long: ${took} ms`);
    assert.match(await savedText(pageId), /typed before the lid was closed/);
    assert.deepEqual(await connections(server.applicationName), {});
  } finally {
    server.child.kill('SIGKILL');
  }
});

for (const [ms, who] of [[0, 'does not answer'], [500, 'does not answer'], [990, 'does not answer'], [500, 'is asleep']] as const) {
  test(`the stop comes ${ms} ms after a lock has asked for the last letters, and one browser ${who}: the lock is finished and answered, the last letters are saved, and the stop is not held up`, async () => {
    const { actor, pageId } = await accountWithPage('lock');
    const server = await startServer('lock');
    try {
      const token = await signIn(server, actor);
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const made = await fetch(`${server.url}/workspaces/${actor.workspaceId}/pages`, { method: 'POST', headers, body: JSON.stringify({ title: 'New parent' }) });
      const { id: parentId } = (await made.json()) as { id: string };
      const [typist, silent] = [await connectEditor(server.url, token, pageId), await connectEditor(server.url, token, pageId)];
      typist.type('typed before the lock');
      await until('the edit reached the server', () => silent.text().includes('typed before the lock'));
      if (who === 'is asleep') silent.ws.pause();
      else silent.ws.send = () => undefined;
      // Typed, and not sent yet: a browser collects it for 75 ms.
      typist.doc.transact(() => typist.type('the last letters'), 'remote');
      let asked = false;
      typist.ws.on('message', (msg: ArrayBuffer, isBinary: boolean) => {
        const [kind, step] = new Uint8Array(msg);
        asked ||= isBinary && kind === MSG_SYNC && step === syncProtocol.messageYjsSyncStep1;
      });
      const locking = fetch(`${server.url}/pages/${pageId}`, { method: 'PATCH', headers, body: JSON.stringify({ parentId, locked: true }) }).then((res) => res.status, String);
      await until('the lock asks', () => asked);
      await new Promise((resolve) => setTimeout(resolve, ms));
      const from = Date.now();
      server.child.kill('SIGTERM');
      assert.deepEqual(await server.exited, { code: 0, signal: null }, server.output());
      const took = Date.now() - from;
      assert.ok(took < SHUTDOWN_LIMITS.closeAppMs, `not held up for long: ${took} ms`);
      const status = await locking;
      const { rows: [page] } = await superC.query('SELECT locked, parent_id FROM pages WHERE id = $1', [pageId]);
      assert.deepEqual([status, page], [200, { locked: true, parent_id: parentId }], 'both or nothing');
      const text = await savedText(pageId);
      for (const words of ['typed before the lock', 'the last letters']) assert.equal(text.split(words).length, 2, `${words}: ${text}`);
      const told = who === 'is asleep' ? [typist] : [typist, silent];
      for (const browser of told) assert.notEqual(await browser.closeCode, 1006, 'told, not cut off');
      assert.deepEqual(await connections(server.applicationName), {});
    } finally {
      server.child.kill('SIGKILL');
    }
  });
}

test('a keep-alive connection with a request in flight does not hold up the stop: it is answered and the code is 0', async () => {
  const { actor } = await accountWithPage('keepalive');
  const server = await startServer('keepalive');
  const agent = new http.Agent({ keepAlive: true }); // as cloudflared does in production
  const body = JSON.stringify({ email: actor.email, password: 'password123' });
  const headers = { 'content-type': 'application/json', 'content-length': body.length };
  const login = () => {
    const req = http.request(`${server.url}/auth/login`, { method: 'POST', agent, headers });
    const status = new Promise<number | undefined>((resolve, reject) => {
      req.on('response', (res) => res.resume().on('end', () => resolve(res.statusCode)));
      req.on('error', reject);
    });
    return { req, status };
  };
  try {
    const first = login();
    first.req.end(body);
    assert.equal(await first.status, 200);
    const inFlight = login();
    inFlight.req.write(body.slice(0, 5));
    await new Promise((resolve) => setTimeout(resolve, 300)); // by now the server has the request, not yet its end
    const from = Date.now();
    server.child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 100));
    inFlight.req.end(body.slice(5));
    assert.equal(await inFlight.status, 200);
    assert.deepEqual(await server.exited, { code: 0, signal: null }, server.output());
    const took = Date.now() - from;
    assert.ok(took < CLIENT_STALL_MS, `${took} ms`);
  } finally {
    agent.destroy();
    server.child.kill('SIGKILL');
  }
});

test('a request that never ends: after the time limit the rooms are saved anyway, the pools closed, and the code is 1', async () => {
  const app = buildApp();
  const actor = await registerActor(app, 'stuck');
  const pageId = await createPage(app, actor, 'Open at shutdown');
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const editors = await openEditors(url, actor.token, pageId);
  await editors.type('typed while a request hangs');

  // An upload that stops half way: the HTTP server waits for it, so app.close() does too.
  const stuck = net.connect(Number(new URL(url).port), '127.0.0.1');
  stuck.on('error', () => {});
  await new Promise((resolve) => stuck.on('connect', resolve));
  stuck.write('POST /auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
  await new Promise((resolve) => setTimeout(resolve, 100));

  const errors = mock.method(console, 'error', () => {});
  const codes: number[] = [];
  let closing: Promise<unknown> = Promise.resolve();
  try {
    const shutdown = createShutdown(
      {
        closeApp: () => (closing = app.close()),
        saveRooms: async () => {
          assert.equal(await savedText(pageId), '', 'closing the app did not get as far as saving');
          await closeAllCollabRooms();
        },
        closePools: async () => {
          assert.match(await savedText(pageId), /typed while a request hangs/, 'saved before the pools close');
          await closeDatabasePools();
        },
        exit: (code) => codes.push(code),
      },
      { ...SHUTDOWN_LIMITS, closeAppMs: 300 },
    );
    await shutdown('SIGTERM');
    assert.deepEqual(codes, [1]);
    assert.deepEqual(
      errors.mock.calls.map((c) => JSON.parse(c.arguments[0] as string)).map((l) => [l.step, l.err]),
      [['close app', 'Error: not done after 300 ms']],
    );
  } finally {
    errors.mock.restore();
    stuck.destroy();
    await closing;
  }
});

test('order, exit code and time limit of every step, when each works, fails or hangs', async () => {
  const works = async () => {};
  const fails = async () => {
    throw new Error('broken');
  };
  const hangs = () => new Promise<never>(() => {});
  const run = async (steps: Partial<ShutdownSteps>, signals = ['SIGTERM']) => {
    const calls: string[] = [];
    const lines: Array<Record<string, unknown>> = [];
    const step = (name: string, fn: () => Promise<unknown>) => () => {
      calls.push(name);
      return fn();
    };
    const errors = mock.method(console, 'error', (line: string) => lines.push(JSON.parse(line)));
    const infos = mock.method(console, 'log', () => {});
    try {
      const shutdown = createShutdown(
        {
          closeApp: step('app', steps.closeApp ?? works),
          saveRooms: step('rooms', steps.saveRooms ?? works),
          closePools: step('pools', steps.closePools ?? works),
          exit: (code) => calls.push(`exit ${code}`),
        },
        { closeAppMs: 30, saveRoomsMs: 20, closePoolsMs: 10 },
      );
      await Promise.all(signals.map((s) => shutdown(s)));
    } finally {
      errors.mock.restore();
      infos.mock.restore();
    }
    return { calls: calls.join(', '), errors: lines.map((l) => `${l.step}: ${l.err}`) };
  };

  assert.deepEqual(await run({}), { calls: 'app, pools, exit 0', errors: [] });
  assert.deepEqual(await run({}, ['SIGTERM', 'SIGINT', 'SIGTERM']), { calls: 'app, pools, exit 0', errors: [] });
  assert.deepEqual(await run({ closeApp: fails }), { calls: 'app, rooms, pools, exit 1', errors: ['close app: Error: broken'] });
  assert.deepEqual(await run({ closeApp: hangs, saveRooms: hangs, closePools: hangs }), {
    calls: 'app, rooms, pools, exit 1',
    errors: [
      'close app: Error: not done after 30 ms',
      'save rooms: Error: not done after 20 ms',
      'close database pools: Error: not done after 10 ms',
    ],
  });
  assert.deepEqual(await run({ closePools: fails }), { calls: 'app, pools, exit 1', errors: ['close database pools: Error: broken'] });
});

test('all the time limits together end the stop before systemd would kill the process', () => {
  const TIMEOUT_STOP_SEC = 30; // the systemd units of a deployment
  const { closeAppMs, saveRoomsMs, closePoolsMs } = SHUTDOWN_LIMITS;
  assert.ok(closeAppMs + saveRoomsMs + closePoolsMs <= (TIMEOUT_STOP_SEC - 5) * 1000, 'with 5 s to spare');
  assert.ok(CLIENT_STALL_MS >= 1000, 'an editor on a slow connection has time to answer');
  assert.ok(CLIENT_STALL_MS * 2 < closeAppMs, 'a sleeping editor leaves enough time to save the rooms');
});

test('an old query that the database library could not even read does not keep its pool open', async () => {
  const name = `jotbury_oldquery_${process.pid}`;
  const client = new PrismaClient({ datasources: { db: { url: named(process.env.APP_DATABASE_URL, 'notion_test_user', name) } } });
  await client.$queryRaw`SELECT 1`;
  let props: Prisma.InputJsonObject = {};
  for (let i = 0; i < 200; i++) props = { a: props };
  await assert.rejects(client.block.create({ data: { pageId: 'x', workspaceId: 'x', position: 'V', type: 'x', props } }), /recursion limit exceeded/);
  assert.deepEqual(await connections(name), { notion_test_user: 1 });
  await closePool(client);
  assert.deepEqual(await connections(name), {});
});

test('a stop after a request with JSON nested 200 deep: the request was a 400, and the code is 0', async () => {
  const { actor, pageId } = await accountWithPage('badrequest');
  const server = await startServer('badrequest');
  try {
    const headers = { authorization: `Bearer ${await signIn(server, actor)}`, 'content-type': 'application/json' };
    const body = `{"pageId":"${pageId}","type":"paragraph","props":${'{"a":'.repeat(200)}1${'}'.repeat(200)}}`;
    assert.equal((await fetch(`${server.url}/blocks`, { method: 'POST', headers, body })).status, 400);
    server.child.kill('SIGTERM');
    assert.deepEqual(await server.exited, { code: 0, signal: null }, server.output());
    assert.deepEqual(await connections(server.applicationName), {});
  } finally {
    server.child.kill('SIGKILL');
  }
});

test('closing the app survives an old error of the webhook pool', async () => {
  const app = buildApp();
  await app.ready();
  const real = appWorkerPrisma.$disconnect.bind(appWorkerPrisma);
  let calls = 0;
  const disconnect = mock.method(appWorkerPrisma, '$disconnect', async () => {
    if (++calls === 1) throw new Error('recursion limit exceeded');
    await real();
  });
  try {
    await app.close();
    assert.equal(calls, 2);
  } finally {
    disconnect.mock.restore();
  }
});

test('closing the pools: one that fails is reported, and does not keep the others open', async () => {
  const closed: string[] = [];
  let tries = 0;
  const clients = { user: appUserPrisma, auth: appAuthPrisma, worker: appWorkerPrisma };
  const mocks = Object.entries(clients).map(([name, client]) =>
    mock.method(client, '$disconnect', async () => {
      if (name === 'user') {
        tries += 1;
        throw new Error('cannot close');
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      closed.push(name);
    }),
  );
  try {
    await assert.rejects(closeDatabasePools(), { message: 'cannot close' });
    assert.deepEqual(closed, ['auth', 'worker'], 'the others were waited for');
    assert.equal(tries, 2, 'the first error may have been an old one (closePool)');
  } finally {
    mocks.forEach((m) => m.mock.restore());
  }
  await closeDatabasePools();
});
