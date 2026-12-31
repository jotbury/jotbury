import assert from 'node:assert/strict';
// @ts-expect-error ws ships no types and @types/ws is not installed
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { MSG_SYNC } from '../../src/collab/rooms.ts';

export async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function askForTicket(baseUrl: string, token: string, pageId: string): Promise<Response> {
  return fetch(`${baseUrl}/collab/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ pageId }),
  });
}

/** One person's live editor on a page of a listening server: a real ticket, a real WebSocket, a Yjs document in sync. */
export async function connectEditor(baseUrl: string, token: string, pageId: string) {
  const res = await askForTicket(baseUrl, token, pageId);
  assert.equal(res.status, 200);
  const editor = await openEditor(baseUrl, ((await res.json()) as { ticket: string }).ticket, pageId);
  await until('the editor is in sync', editor.synced);
  return editor;
}

/** The same with a ticket, and without waiting for the document: the server may send the person away. `doc`: what the browser already has. */
export async function openEditor(baseUrl: string, ticket: string, pageId: string, doc = new Y.Doc()) {
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/collab/${pageId}`, ['jotbury.collab.v1', `ticket.${ticket}`], {
    headers: { origin: baseUrl },
  });
  ws.binaryType = 'arraybuffer';
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on('close', (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() })),
  );
  const closeCode = closed.then(({ code }) => code);
  /** Every message of the server, as it came. */
  const frames: Buffer[] = [];
  /** The types of the server's messages other than edits ("ready", "reload" ...). */
  const told: string[] = [];
  let synced = false;
  const send = (write: (e: encoding.Encoder) => void) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_SYNC);
    write(enc);
    if (encoding.length(enc) > 1 && ws.readyState === WebSocket.OPEN) ws.send(encoding.toUint8Array(enc));
  };
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') send((e) => syncProtocol.writeUpdate(e, update));
  });
  ws.on('message', (msg: ArrayBuffer, isBinary: boolean) => {
    frames.push(Buffer.from(msg));
    if (!isBinary) {
      told.push((JSON.parse(Buffer.from(msg).toString()) as { type: string }).type);
      return;
    }
    const decoder = decoding.createDecoder(new Uint8Array(msg));
    if (decoding.readVarUint(decoder) !== MSG_SYNC) return;
    send((e) => {
      if (syncProtocol.readSyncMessage(decoder, e, doc, 'remote') === syncProtocol.messageYjsSyncStep2) synced = true;
    });
  });
  await new Promise((resolve, reject) => ws.on('open', resolve).on('error', reject));
  send((e) => syncProtocol.writeSyncStep1(e, doc));
  const fragment = doc.getXmlFragment('default');
  return {
    doc,
    ws,
    closed,
    closeCode,
    frames,
    synced: () => synced,
    told,
    text: (): string => fragment.toString(),
    /** A new paragraph at the top of the page. */
    type(text: string): void {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text)]);
      fragment.insert(0, [paragraph]);
    },
  };
}
