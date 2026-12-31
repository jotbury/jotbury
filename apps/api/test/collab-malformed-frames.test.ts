// No bytes that a page's editor can send over live editing may end the server (review 2026-12-22): one undecodable
// update used to become an unhandled rejection in the room's queue, and the process was gone for everybody.
//
// These tests talk to the real server in a child process, over real WebSockets.

import { test, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type pg from 'pg';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import { buildApp } from '../src/app.ts';
import { MSG_AWARENESS } from '../src/collab/rooms.ts';
import { closeDatabasePools } from '../src/db.ts';
import { createPage, registerActor } from './guests-helpers.ts';
import { contradictoryUpdate, mutate, realFrames, seeded } from './helpers/collab-fuzz.ts';
import { handmade, inRoot, tooDeep } from './helpers/collab-room.ts';
import { accountWithPage, editor, openSuper, para, rawClient, savedText, startServer, syncFrame, until, type Server } from './helpers/collab-server.ts';

const UNDECODABLE = Uint8Array.of(255, 255, 255, 3, 9, 9, 9, 200);

let superC: pg.Client;
let server: Server;

before(async () => {
  superC = await openSuper();
});

beforeEach(async () => {
  server = await startServer();
});

afterEach(() => server.kill());

after(async () => {
  await superC?.end();
  await closeDatabasePools();
});

const update = (bytes: Uint8Array) => syncFrame((e) => syncProtocol.writeUpdate(e, bytes));
const step2 = (bytes: Uint8Array) =>
  syncFrame((e) => {
    encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
    encoding.writeVarUint8Array(e, bytes);
  });
const step1 = (sv: Uint8Array) =>
  syncFrame((e) => {
    encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep1);
    encoding.writeVarUint8Array(e, sv);
  });
const awareness = (bytes: Uint8Array) => {
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, MSG_AWARENESS);
  encoding.writeVarUint8Array(e, bytes);
  return encoding.toUint8Array(e);
};
/** JSON that parses but cannot be written out again: the serialiser runs out of stack. */
const nestedJson = '['.repeat(100_000) + ']'.repeat(100_000);

test('an undecodable update closes its sender with 4002; the server lives and saves what someone else types on another page', async () => {
  const [a, b] = [await accountWithPage('mal-sender'), await accountWithPage('mal-other')];
  const other = await editor(server, b.actor.userId, b.pageId);
  const sender = await rawClient(server, a.actor.userId, a.pageId);
  other.type('typed before the bad frame');
  sender.ws.send(update(UNDECODABLE));
  const { code, reason } = await Promise.race([sender.closed, server.exited.then(() => assert.fail(`the server ended: ${server.output().slice(-1500)}`))]);
  assert.deepEqual({ code, reason }, { code: 4002, reason: 'malformed protocol frame' });
  await server.assertAlive('an undecodable update');
  other.type('typed after the bad frame');
  await until('the other page is saved', async () => /typed after the bad frame/.test(await savedText(superC, b.pageId)));
  assert.match(await savedText(superC, b.pageId), /typed before the bad frame/);
  assert.equal(other.isClosed(), false, 'the other editor stayed connected');
  other.ws.close();
});

test('every kind of bad frame: the sender is closed or ignored, and the page still works for the next connection', async () => {
  const { actor } = await accountWithPage('mal-kinds');
  const app = buildApp();
  const doc = new Y.Doc();
  doc.getXmlFragment('default').insert(0, [para('a real paragraph')]);
  const real = Y.encodeStateAsUpdate(doc);
  const cut = (frame: Uint8Array, n: number) => frame.slice(0, frame.byteLength - n);
  const hugeLength = [0xff, 0xff, 0xff, 0xff, 0x0f];
  const cases: Array<[name: string, frames: Array<Uint8Array | string>, code: number | null]> = [
    ['an empty frame', [new Uint8Array(0)], 4002],
    ['a sync message without a type', [Uint8Array.of(0)], 4002],
    ['an unknown sync type', [Uint8Array.of(0, 9, 1, 1)], 4002],
    ['an unknown message type', [Uint8Array.of(7, 1, 2, 3)], null],
    ['a text frame', ['not a protocol frame'], null],
    ['garbage as sync step 2', [step2(UNDECODABLE)], 4002],
    ['a cut-off update frame', [cut(update(real), 5)], 4002],
    ['an update cut off inside its content', [update(cut(real, 9))], 4002],
    ['a length prefix far past the end of the frame', [Uint8Array.of(0, 2, ...hugeLength, 1)], 4002],
    ['a struct count far past the end of the update', [update(Uint8Array.of(1, 0x80, 0x80, 0x80, 0x10, 7, 0))], 4002],
    ['garbage as a state vector', [step1(Uint8Array.of(200, 200, 200))], 4002],
    ['a state vector cut off in a length prefix', [Uint8Array.of(0, 0, ...hugeLength)], 4002],
    ['garbage as awareness', [awareness(Uint8Array.of(1, 200, 200, 200))], 4002],
    ['a cut-off awareness frame', [Uint8Array.of(1, ...hugeLength)], 4002],
    ['awareness state that is not JSON', [awareness(Uint8Array.of(1, 5, 1, 2, 123, 123))], null],
    ['JSON that cannot be written out again', [update(handmade(1, (e) => { inRoot(e, 5); encoding.writeVarString(e, nestedJson); }))], 4002],
    // Embedded documents: a 4 MB update of them takes over a gigabyte once Yjs has read it. The editor makes none.
    ['an embedded document', [update(handmade(1, (e) => { inRoot(e, 9); encoding.writeVarString(e, 'guid'); encoding.writeAny(e, {}); }))], 4002],
    ['an update that throws while it is applied', [update(tooDeep(900))], 4002],
  ];
  try {
    for (const [name, frames, code] of cases) {
      const pageId = await createPage(app, actor, name);
      const sender = await rawClient(server, actor.userId, pageId);
      for (const frame of frames) {
        sender.ws.send(frame);
        await sender.settled();
      }
      if (code === null) assert.equal(sender.isClosed(), false, `${name}: ignored`);
      else {
        const gone = await Promise.race([sender.closed, server.exited.then(() => assert.fail(`${name} ended the server: ${server.output().slice(-1500)}`))]);
        assert.deepEqual(gone, { code, reason: 'malformed protocol frame' }, name);
      }
      const next = await editor(server, actor.userId, pageId);
      next.type(`works after ${name}`);
      await next.settled();
      assert.equal(next.isClosed(), false, `${name}: the next connection edits the page`);
      next.ws.close();
      sender.ws.close();
      await server.assertAlive(name);
    }
  } finally {
    await app.close();
  }
});

test('broken WebSocket framing itself (bad opcode, unmasked, invalid text, oversized) costs only the connection', async () => {
  const { actor, pageId } = await accountWithPage('mal-ws');
  const { hostname, port } = new URL(server.url);
  const handshake = async () => {
    const ticket = await server.ticket(actor.userId, pageId);
    const sock = net.connect(Number(port), hostname);
    const over = new Promise<void>((resolve) => sock.on('close', () => resolve()).on('error', () => resolve()));
    const open = new Promise<void>((resolve) => sock.once('data', (d) => { assert.match(d.toString('latin1'), /^HTTP\/1\.1 101/); resolve(); }));
    sock.write(
      `GET /collab/${pageId} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nOrigin: ${server.url}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Protocol: jotbury.collab.v1, ticket.${ticket}\r\n\r\n`,
    );
    await open;
    return { sock, over };
  };
  const mask = [0, 0, 0, 0];
  for (const [name, bytes] of [
    ['a reserved opcode', [0x83, 0x81, ...mask, 1]],
    ['an unmasked frame', [0x82, 0x01, 1]],
    ['text that is not UTF-8', [0x81, 0x82, ...mask, 0xff, 0xff]],
    ['a frame announced as exabytes', [0x82, 0xff, 0x0f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...mask]],
    ['a continuation of nothing', [0x80, 0x81, ...mask, 1]],
    ['an overlong control frame', [0x89, 0xfe, 0x01, 0x00, ...mask]],
  ] as Array<[string, number[]]>) {
    const { sock, over } = await handshake();
    sock.write(Uint8Array.from(bytes));
    await over;
    await server.assertAlive(name);
  }
});

test('thousands of mutated and contradictory frames: the server stays up while someone else types on another page and is saved', async () => {
  const SEED = 20261222;
  const FRAMES = 4_000;
  const victim = await accountWithPage('fuzz-victim');
  const app = buildApp();
  // Each connects about 200 times, because a bad frame ends the connection; the server takes 300 a minute from one person.
  const attackers = await Promise.all(Array.from({ length: 12 }, (_, i) => registerActor(app, `fuzz-${i}`)));
  const lines = await Promise.all(attackers.map(async (actor) => ({ actor, pageId: await createPage(app, actor, 'Fuzzed') })));
  await app.close();

  const other = await editor(server, victim.actor.userId, victim.pageId);
  const closes: Record<number, number> = {};
  let sent = 0;
  let taken = 0;
  let typed = 0;
  let lastTyped = 0;
  await Promise.all(
    lines.map(async ({ actor, pageId }, line) => {
      const random = seeded(SEED + line);
      const frames = realFrames(1_000 + line);
      // The page starts with the document the frames belong to, so that updates meet real structs.
      const base = await rawClient(server, actor.userId, pageId, true);
      for (const frame of frames) base.ws.send(frame);
      await base.settled();
      base.ws.close();
      while (sent < FRAMES) {
        const client = await rawClient(server, actor.userId, pageId, true);
        // Under the per-second rate limit, which would close the connection before the frame is looked at.
        for (let n = 0; n < 25 && !client.isClosed(); n++) {
          const frame = random() < 0.5
            ? mutate(random, frames[Math.floor(random() * frames.length)])
            : update(contradictoryUpdate(random, [1_000 + line, 1, 2, 3]));
          client.ws.send(frame);
          sent += 1;
          await client.settled();
          if (!client.isClosed()) taken += 1;
        }
        if (!client.isClosed()) client.ws.close();
        const { code, reason } = await client.closed;
        // 1013 asks the browser to connect again: its page was just closing behind the last connection, or somebody else's
        // update made the room ask for what it had parked.
        const again = code === 1013 && ['room unavailable', 'edits needed again'].includes(String(reason));
        assert.ok([1005, 4002, 4008].includes(code) || again, `closed with ${code} ${reason} after ${sent} frames (seed ${SEED}): ${server.output().slice(-2000)}`);
        closes[code] = (closes[code] ?? 0) + 1;
        // A brisk typist, well under the 30 updates a second one person may send.
        if (Date.now() - lastTyped < 100) continue;
        lastTyped = Date.now();
        other.type(`line ${++typed} of the other page`);
      }
    }),
  );
  await server.assertAlive(`${sent} mutated frames, seed ${SEED}`);
  assert.ok(closes[4002] > FRAMES / 10, `many were malformed: ${JSON.stringify(closes)}`);
  assert.ok(taken > FRAMES / 10, `and many were taken in: ${taken}`);
  assert.ok(typed > 10, `the other person kept typing: ${typed}`);
  assert.equal(other.isClosed(), false, 'the other person was never disconnected');
  await until('everything typed on the other page is saved', async () => {
    const saved = await savedText(superC, victim.pageId);
    return Array.from({ length: typed }, (_, i) => `line ${i + 1} of the other page"`).every((l) => saved.includes(l));
  });
  // Every fuzzed page still opens and takes an edit.
  for (const { actor, pageId } of lines) {
    const next = await editor(server, actor.userId, pageId, true);
    next.type('still works');
    await next.settled();
    assert.equal(next.isClosed(), false, pageId);
    next.ws.close();
  }
  assert.doesNotMatch(server.output(), /collab edit batch failed/, 'every bad frame was foreseen');
  assert.doesNotMatch(server.output(), /collab room restarted/, 'what the copy of a room takes, the room takes');
  console.log(`# fuzz: ${sent} frames, ${taken} taken in, closes ${JSON.stringify(closes)}, ${typed} lines typed meanwhile`);
});
