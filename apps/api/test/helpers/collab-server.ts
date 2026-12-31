// The real API server (`node src/server.ts`) as a child process, and live-editing clients that talk to it over real
// WebSockets. Used by the collab robustness tests, where "the process is still there" is the thing to prove.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import pg from 'pg';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { buildApp } from '../../src/app.ts';
import { MSG_SYNC } from '../../src/collab/rooms.ts';
import { type Actor, createPage, registerActor, SUPER_CFG } from '../guests-helpers.ts';

const API_DIR = path.resolve(import.meta.dirname, '../..');

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export async function openSuper(): Promise<pg.Client> {
  const client = new pg.Client(SUPER_CFG);
  await client.connect();
  return client;
}

/** What the page's document block holds: the text as it is saved for everything outside live editing. */
export async function savedText(superC: pg.Client, pageId: string): Promise<string> {
  const res = await superC.query(`SELECT content FROM blocks WHERE page_id = $1 AND type = 'doc' AND deleted_at IS NULL`, [pageId]);
  return res.rows.map((r) => r.content).join('');
}

/** What the stored live-editing state of the page holds. */
export async function storedYText(superC: pg.Client, pageId: string): Promise<string> {
  const res = await superC.query(`SELECT state FROM page_ydocs WHERE page_id = $1`, [pageId]);
  if (res.rowCount === 0) return '';
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(res.rows[0].state as Buffer));
  const text = doc.getXmlFragment('default').toString();
  doc.destroy();
  return text;
}

export function syncFrame(write: (e: encoding.Encoder) => void): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MSG_SYNC);
  write(enc);
  return encoding.toUint8Array(enc);
}

export function para(text: string): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  return p;
}

export interface Server {
  child: ChildProcess;
  url: string;
  output: () => string;
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** A ticket minted inside the server. */
  ticket: (userId: string, pageId: string, unsuspend?: boolean) => Promise<string>;
  /** Fails the test unless the process is there and answers. */
  assertAlive: (after: string) => Promise<void>;
  kill: () => Promise<void>;
}

/** The server as in production, without the webhook worker (it would send what other tests left queued). */
export async function startServer(env: Record<string, string> = {}): Promise<Server> {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(free));
    });
  });
  const child = spawn(process.execPath, ['--import', path.join(API_DIR, 'test/helpers/collab-child.mjs'), 'src/server.ts'], {
    cwd: API_DIR,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      PORT: String(port),
      JWT_SECRET: randomBytes(32).toString('hex'),
      APP_DATABASE_URL: process.env.APP_DATABASE_URL ?? 'postgresql://notion_test_user@127.0.0.1:5432/notion_test',
      AUTH_DATABASE_URL: process.env.AUTH_DATABASE_URL ?? 'postgresql://notion_auth_user@127.0.0.1:5432/notion_test',
      ...env,
    },
  });
  let output = '';
  child.stdout!.on('data', (d) => (output += d));
  child.stderr!.on('data', (d) => (output += d));
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })),
  );
  const waiting = new Map<number, (ticket: string) => void>();
  child.on('message', (m: { id: number; ticket: string }) => waiting.get(m.id)?.(m.ticket));
  let asked = 0;
  const url = `http://127.0.0.1:${port}`;
  await until('the server listens', () => {
    assert.equal(child.exitCode, null, output);
    return output.includes('jotbury api listening on ');
  });
  return {
    child,
    url,
    output: () => output,
    exited,
    ticket: (userId, pageId, unsuspend = false) =>
      new Promise((resolve) => {
        const id = ++asked;
        waiting.set(id, resolve);
        child.send({ ask: 'ticket', id, userId, pageId, credentialVersion: 0, unsuspend });
      }),
    async assertAlive(after) {
      assert.equal(child.exitCode, null, `the server ended after ${after}: ${output.slice(-2000)}`);
      const res = await fetch(`${url}/workspaces`).catch((err: unknown) => assert.fail(`no answer after ${after}: ${String(err)}\n${output.slice(-2000)}`));
      assert.equal(res.status, 401, after);
    },
    async kill() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

/** An account and an empty page of its own, made through an app in this process. */
export async function accountWithPage(label: string, title = 'Live editing'): Promise<{ actor: Actor; pageId: string }> {
  const app = buildApp();
  const actor = await registerActor(app, label);
  const pageId = await createPage(app, actor, title);
  await app.close();
  return { actor, pageId };
}

export interface RawClient {
  ws: any;
  closed: Promise<{ code: number; reason: string }>;
  isClosed: () => boolean;
  /** Resolves once the server has read everything sent before it, or the connection is closed. */
  settled: () => Promise<void>;
}

/** Cloudflare names each visitor's address. Whoever is signed in is counted by person, wherever they come from. */
let visitors = 0;
const visitorAddress = () => ['10', ++visitors >> 16, (visitors >> 8) & 255, visitors & 255].join('.');

/** A bare connection to a page's live editing, past the server's greeting: the test sends whatever bytes it likes. */
export async function rawClient(server: Server, userId: string, pageId: string, unsuspend = false): Promise<RawClient> {
  const ticket = await server.ticket(userId, pageId, unsuspend);
  const ws = new WebSocket(`${server.url.replace('http', 'ws')}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
    headers: { origin: server.url, 'cf-connecting-ip': visitorAddress() },
  });
  ws.binaryType = 'arraybuffer';
  let over = false;
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on('close', (code: number, reason: Buffer) => {
      over = true;
      resolve({ code, reason: reason.toString() || failure });
    }),
  );
  let failure = '';
  ws.on('error', (err: Error) => (failure = String(err)));
  const ready = new Promise<void>((resolve) =>
    ws.on('message', (msg: Buffer, isBinary: boolean) => {
      if (!isBinary && JSON.parse(msg.toString()).type === 'ready') resolve();
    }),
  );
  await Promise.race([ready, closed]);
  return {
    ws,
    closed,
    isClosed: () => over,
    settled: () =>
      Promise.race([
        closed.then(() => undefined),
        new Promise<void>((resolve) => {
          ws.once('pong', () => resolve());
          ws.ping();
        }),
      ]),
  };
}

export interface Editor extends RawClient {
  doc: Y.Doc;
  text: () => string;
  type: (text: string) => void;
}

/** A connection that keeps a document in sync, as the web app does. */
export async function editor(server: Server, userId: string, pageId: string, unsuspend = false): Promise<Editor> {
  const client = await rawClient(server, userId, pageId, unsuspend);
  const { ws } = client;
  const doc = new Y.Doc();
  let synced = false;
  const send = (frame: Uint8Array) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(frame);
  };
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') send(syncFrame((e) => syncProtocol.writeUpdate(e, update)));
  });
  ws.on('message', (msg: ArrayBuffer, isBinary: boolean) => {
    if (!isBinary) return;
    const decoder = decoding.createDecoder(new Uint8Array(msg));
    if (decoding.readVarUint(decoder) !== MSG_SYNC) return;
    const reply = syncFrame((e) => {
      if (syncProtocol.readSyncMessage(decoder, e, doc, 'remote') === syncProtocol.messageYjsSyncStep2) synced = true;
    });
    if (reply.byteLength > 1) send(reply);
  });
  send(syncFrame((e) => syncProtocol.writeSyncStep1(e, doc)));
  await until('the editor is in sync', () => {
    assert.equal(client.isClosed(), false, 'the connection was closed before it was in sync');
    return synced;
  });
  return {
    ...client,
    doc,
    text: () => doc.getXmlFragment('default').toString(),
    type: (text) => doc.getXmlFragment('default').push([para(text)]),
  };
}
