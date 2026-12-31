// Live-editing rooms in this process, joined through fake sockets: a test sees each frame go in and out, and can make
// the database or a check fail at one exact place.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { checkCollabAccess } from '../../src/collab/access.ts';
import { getRoomForTest, joinCollabRoom, MSG_SYNC, type CollabSocket } from '../../src/collab/rooms.ts';
import { type Actor, addMember, type App, createPage, registerActor } from '../guests-helpers.ts';
import { syncFrame } from './collab-server.ts';

export interface Peer {
  actor: Actor;
  socket: CollabSocket;
  /** Its document: what it typed and what the server sent it. */
  doc: Y.Doc;
  /** The JSON messages it received. */
  control: Array<Record<string, any>>;
  closes: Array<{ code?: number; reason?: string }>;
  send: (frame: Uint8Array) => void;
  update: (bytes: Uint8Array) => void;
  /** Sends `bytes` as the answer to a sync request, the only message in which a browser sends other people's words. */
  answer: (bytes: Uint8Array) => void;
  /** Changes its document and sends the change. */
  type: (change: string | ((root: Y.XmlFragment) => void)) => void;
  text: () => string;
  /** The connection is gone: the browser closed, or the network did. */
  leave: () => void;
}

export function paragraph(text: string): Y.XmlElement {
  const p = new Y.XmlElement('paragraph');
  p.insert(0, [new Y.XmlText(text)]);
  return p;
}

export interface Page {
  id: string;
  workspaceId: string;
  join: (actor: Actor, opts?: { canWrite?: boolean; doc?: Y.Doc; earlyMessages?: Uint8Array[]; sessionId?: string; guest?: boolean; line?: (deliver: () => void) => void; gone?: boolean }) => Promise<Peer>;
}

export async function newPage(app: App, owner: Actor, title = 'Room'): Promise<Page> {
  return pageById(await createPage(app, owner, title), owner.workspaceId!);
}

export function pageById(id: string, workspaceId: string): Page {
  return {
    id,
    workspaceId,
    async join(actor, { canWrite = true, doc = new Y.Doc(), earlyMessages, sessionId, guest, line, gone } = {}) {
      const handlers = new Map<string, (...args: any[]) => void>();
      const control: Peer['control'] = [];
      const closes: Peer['closes'] = [];
      const send = (frame: Uint8Array) => handlers.get('message')?.(Buffer.from(frame), true);
      const socket: CollabSocket = {
        readyState: gone ? 3 : 1, // gone: the connection ended while the page was loading
        send(data) {
          if (typeof data === 'string') {
            control.push(JSON.parse(data));
            return;
          }
          const decoder = decoding.createDecoder(data);
          if (decoding.readVarUint(decoder) !== MSG_SYNC) return;
          const reply = syncFrame((e) => void syncProtocol.readSyncMessage(decoder, e, doc, 'remote'));
          if (reply.byteLength > 1) queueMicrotask(() => send(reply));
        },
        close(code, reason) {
          closes.push({ code, reason });
          socket.readyState = 3;
        },
        ping: () => undefined,
        terminate() {
          closes.push({});
          socket.readyState = 3;
        },
        on: (event, listener) => void handlers.set(event, listener),
        off: (event) => void handlers.delete(event),
      };
      if (line) {
        const { send: deliver } = socket;
        socket.send = (data) => line(() => deliver(data));
      }
      const { credentialEpoch } = await checkCollabAccess(actor.userId, id);
      await joinCollabRoom({
        pageId: id,
        workspaceId,
        userId: actor.userId,
        userName: actor.name,
        canWrite,
        credentialEpoch,
        sessionId,
        guest,
        socket,
        earlyMessages: earlyMessages?.map((raw) => ({ raw: Buffer.from(raw), isBinary: true })),
      });
      const update = (bytes: Uint8Array) => send(syncFrame((e) => syncProtocol.writeUpdate(e, bytes)));
      doc.on('update', (u: Uint8Array, origin: unknown) => {
        if (origin !== 'remote') update(u);
      });
      send(syncFrame((e) => syncProtocol.writeSyncStep1(e, doc)));
      return {
        actor,
        socket,
        doc,
        control,
        closes,
        send,
        update,
        answer: (bytes) =>
          send(syncFrame((e) => {
            encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
            encoding.writeVarUint8Array(e, bytes);
          })),
        type: (change) => doc.transact(() => (typeof change === 'string' ? doc.getXmlFragment('default').push([paragraph(change)]) : change(doc.getXmlFragment('default')))),
        text: () => doc.getXmlFragment('default').toString(),
        leave() {
          socket.readyState = 3;
          handlers.get('close')?.();
        },
      };
    },
  };
}

/** An owner and `others` more editors of the same workspace. */
export async function team(app: App, others: number): Promise<[Actor, ...Actor[]]> {
  const owner = await registerActor(app, 'room-owner');
  const members: Actor[] = [];
  for (let i = 0; i < others; i++) {
    const member = await registerActor(app, `room-${i}`);
    await addMember(app, owner, member, 'editor');
    members.push(member);
  }
  return [owner, ...members];
}

const guestsAtStart = process.env.JOTBURY_GUESTS;
/** After a test that needed guests on or off: as this run was started again, so that a run with guests on has them on in every test. */
export function guestsAsStarted(): void {
  if (guestsAtStart === undefined) delete process.env.JOTBURY_GUESTS;
  else process.env.JOTBURY_GUESTS = guestsAtStart;
}

/** The session that `actor` is signed in with. */
export const sessionOf = (actor: Actor): string => JSON.parse(Buffer.from(actor.token.split('.')[1], 'base64url').toString()).sid;

/** With guests on, the server asks for the rights once more right after each join: until it has the answers. */
export async function rightsAsked(page: Page): Promise<void> {
  const { clients } = getRoomForTest(page.id) as unknown as { clients: Map<string, { rechecks: number }> };
  await eventually('the rights are known', () => [...clients.values()].every((c) => c.rechecks === 0));
}

/** Every structured log line written while `run` runs. With `lines` of its own the caller can read them meanwhile. */
export async function logged(run: () => Promise<void>, lines: Array<Record<string, any>> = []): Promise<Array<Record<string, any>>> {
  const take = (line: unknown) => void lines.push(JSON.parse(String(line)));
  const spies = [mock.method(console, 'error', take), mock.method(console, 'warn', take)];
  try {
    await run();
  } finally {
    for (const spy of spies) spy.mock.restore();
  }
  return lines;
}

/** One update holding the structs that `write` writes for `client` from `clock` on, and no deletes. */
export function handmade(structs: number, write: (e: encoding.Encoder) => void, client = 7, clock = 0): Uint8Array {
  const e = encoding.createEncoder();
  for (const n of [1, structs, client, clock]) encoding.writeVarUint(e, n);
  write(e);
  encoding.writeVarUint(e, 0);
  return encoding.toUint8Array(e);
}

/** A struct with this content, in the page's root. */
export function inRoot(e: encoding.Encoder, contentRef: number, root = 'default'): void {
  encoding.writeUint8(e, contentRef);
  encoding.writeVarUint(e, 1);
  encoding.writeVarString(e, root);
}

/** Structs of `client` that were garbage collected, `length` long: an update like any other. */
export function collected(client: number, length = 2, clock = 0): Uint8Array {
  return handmade(1, (e) => {
    encoding.writeUint8(e, 0);
    encoding.writeVarUint(e, length);
  }, client, clock);
}

export const LEVELS = 20_000;

/** An update that decodes and throws while it is applied: elements nested so deep that deleting the outermost, which it
 *  does as well, runs out of stack. With `after` it waits for that struct, and throws once it is there. */
export function tooDeep(client: number, after?: { client: number; clock: number }): Uint8Array {
  const e = encoding.createEncoder();
  const num = (...ns: number[]) => ns.forEach((n) => encoding.writeVarUint(e, n));
  num(1, LEVELS, client, 0);
  for (let level = 0; level < LEVELS; level++) {
    if (level > 0) {
      encoding.writeUint8(e, 7);
      num(0, client, level - 1);
    } else if (after) {
      encoding.writeUint8(e, 7 | 128);
      num(after.client, after.clock);
    } else {
      inRoot(e, 7);
    }
    num(3);
    encoding.writeVarString(e, 'paragraph');
  }
  num(1, client, 1, 0, 1);
  return encoding.toUint8Array(e);
}

/** Polls `check`; for what only the database or another room can tell. */
export async function eventually(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
