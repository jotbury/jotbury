import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildApp } from '../src/app.ts';
import { appAuthPrisma, appUserPrisma } from '../src/db.ts';
import { CLIENT_STALL_MS } from '../src/http-connections.ts';
import { SHUTDOWN_LIMITS } from '../src/shutdown.ts';
import { registerActor } from './guests-helpers.ts';

// What app.close() does with the connections that are open at that moment. The real server, with signals and exit codes,
// is in server-shutdown.test.ts.

after(async () => {
  await appAuthPrisma.$disconnect();
  await appUserPrisma.$disconnect();
});

const BIG = crypto.randomBytes(12 * 1024 * 1024).toString('hex'); // 24 MB, far more than the socket buffers hold

interface Running {
  app: ReturnType<typeof buildApp>;
  port: number;
  /** Resolves with the milliseconds that app.close() took. */
  stop: () => Promise<number>;
}

async function start(extra: (app: ReturnType<typeof buildApp>) => void = () => {}): Promise<Running> {
  const app = buildApp();
  extra(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as net.AddressInfo;
  return {
    app,
    port,
    async stop() {
      const from = Date.now();
      await app.close();
      return Date.now() - from;
    },
  };
}

/** A raw connection that remembers what it received. */
async function connect(port: number, send?: string) {
  const socket = net.connect(port, '127.0.0.1');
  const chunks: Buffer[] = [];
  socket.on('data', (c) => chunks.push(c));
  socket.on('error', () => {}); // a reset counts as closed
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  if (send !== undefined) socket.write(send);
  return { socket, closed, received: () => Buffer.concat(chunks).toString('latin1') };
}

const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;

test('a keep-alive connection whose request is answered during the stop is closed right after the answer', async () => {
  let answer = () => {};
  const s = await start((app) =>
    app.get('/slow', async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      return { done: true };
    }),
  );
  const agent = new http.Agent({ keepAlive: true });
  const response = new Promise<{ status?: number; connection?: string; body: string }>((resolve, reject) => {
    http
      .get({ port: s.port, host: '127.0.0.1', path: '/slow', agent }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body }));
      })
      .on('error', reject);
  });
  await sleep(200); // the request has arrived
  const stopping = s.stop();
  await sleep(100);
  answer();
  assert.deepEqual(await response, { status: 200, connection: 'close', body: '{"done":true}' });
  const took = await stopping;
  assert.ok(took < 1000, `closed right after the answer, not after the keep-alive time: ${took} ms`);
  agent.destroy();
});

for (const [name, send] of [
  ['nothing sent yet', undefined],
  ['an answered request, kept alive', get('/health')],
  ['half a request line', 'GET /he'],
  ['headers not finished', 'GET /health HTTP/1.1\r\nHost: x\r\n'],
] as const) {
  test(`a connection with no request to answer is closed at once: ${name}`, async () => {
    const s = await start();
    const client = await connect(s.port, send);
    await sleep(200);
    const took = await s.stop();
    assert.ok(took < 1000, `${took} ms`);
    await client.closed;
  });
}

test('a client that stops in the middle of its upload is given up on, one that goes on sending is not', async () => {
  const s = await start((app) => app.post('/echo-length', async (req) => ({ length: (req.body as { a: string }).a.length })));
  const head = (length: number) =>
    `POST /echo-length HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n\r\n`;
  const stalled = await connect(s.port, `${head(100)}{`);
  const body = JSON.stringify({ a: 'x'.repeat(50) });
  const slow = await connect(s.port, head(body.length));
  await sleep(100);
  const stopping = s.stop();
  // 4 pieces, each sooner than the limit, all of them together later than the limit
  const pieces = body.match(/.{1,15}/g)!;
  for (const piece of pieces) {
    await sleep(CLIENT_STALL_MS / 3);
    slow.socket.write(piece);
  }
  await slow.closed;
  assert.match(slow.received(), /^HTTP\/1\.1 200 .*\{"length":50\}$/s);
  assert.equal(stalled.received(), '');
  const took = await stopping;
  assert.ok(took > CLIENT_STALL_MS && took < CLIENT_STALL_MS * 3, `${took} ms`);
});

test('a big answer that is already written reaches a slow client in full', async () => {
  const s = await start((app) => app.get('/big', async () => BIG));
  const client = await connect(s.port);
  client.socket.pause();
  client.socket.write(get('/big'));
  await sleep(300); // the server has handed over everything; most of it still waits for the client
  const stopping = s.stop();
  await sleep(CLIENT_STALL_MS / 3);
  client.socket.resume();
  await client.closed;
  const received = client.received();
  assert.equal(received.slice(received.indexOf('\r\n\r\n') + 4) === BIG, true, `got ${received.length} of ${BIG.length} bytes`);
  assert.ok((await stopping) < CLIENT_STALL_MS * 2);
});

test('a client that no longer reads its answer is given up on', async () => {
  const s = await start((app) => app.post('/big', async () => BIG));
  const client = await connect(s.port);
  client.socket.pause();
  // Not GET: that would count as an event stream.
  client.socket.write('POST /big HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n');
  await sleep(300);
  const took = await s.stop();
  assert.ok(took >= CLIENT_STALL_MS - 100 && took < SHUTDOWN_LIMITS.closeAppMs - 2000, `${took} ms`);
  client.socket.destroy();
});

test('a request the server itself needs long for is waited for, longer than a stalled client is', async () => {
  const s = await start((app) =>
    app.post('/work', async () => {
      await sleep(CLIENT_STALL_MS * 1.5);
      return { worked: true };
    }),
  );
  const client = await connect(s.port, 'POST /work HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n');
  await sleep(100);
  await s.stop();
  assert.match(client.received(), /\{"worked":true\}$/);
});

test('two requests sent in one go are both answered', async () => {
  const s = await start((app) =>
    app.get('/work/:n', async (req) => {
      await sleep(300);
      return { n: (req.params as { n: string }).n };
    }),
  );
  const client = await connect(s.port, get('/work/1') + get('/work/2'));
  await sleep(100);
  await s.stop();
  assert.match(client.received(), /\{"n":"1"\}.*\{"n":"2"\}$/s);
});

test('an upgrade request that did not become a WebSocket, and an event stream that never ends, do not hold the stop', async () => {
  const s = await start();
  const actor = await registerActor(s.app, 'event-stream');
  const nonce = Buffer.from('the sample nonce').toString('base64');
  const upgrade = `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${nonce}\r\n\r\n`;
  const notASocket = await connect(s.port, `GET /health HTTP/1.1\r\nHost: x\r\n${upgrade}`);
  const minted = await s.app.inject({
    method: 'POST',
    url: `/workspaces/${actor.workspaceId}/tokens`,
    headers: { authorization: `Bearer ${actor.token}` },
    payload: { name: 'mcp', scopes: ['pages:read'] },
  });
  const { token } = minted.json() as { token: string };
  const stream = await connect(
    s.port,
    `GET /mcp HTTP/1.1\r\nHost: x\r\nAccept: text/event-stream\r\nAuthorization: Bearer ${token}\r\n\r\n`,
  );
  await sleep(500);
  assert.match(stream.received(), /^HTTP\/1\.1 200 .*text\/event-stream/s);
  const took = await s.stop();
  assert.ok(took < CLIENT_STALL_MS * 1.5, `${took} ms`);
  notASocket.socket.destroy();
  stream.socket.destroy();
});

test('a connection made during the stop is refused', async () => {
  const s = await start((app) =>
    app.get('/slow', async () => {
      await sleep(600);
      return 'ok';
    }),
  );
  const first = await connect(s.port, get('/slow'));
  await sleep(100);
  const stopping = s.stop();
  await sleep(100);
  const late = net.connect(s.port, '127.0.0.1');
  let received = 0;
  late.on('data', (c) => (received += c.length));
  late.on('error', () => {});
  late.on('connect', () => late.write(get('/health')));
  await new Promise<void>((resolve) => late.once('close', () => resolve()));
  assert.equal(received, 0);
  await first.closed;
  assert.match(first.received(), /ok$/);
  await stopping;
});
