import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { checkCollabAccess } from '../src/collab/access.ts';
import { closeAllCollabRooms, getRoomClientCount, joinCollabRoom, type CollabSocket } from '../src/collab/rooms.ts';

// Staging gate 2026-11-24: the "socket is not open, send nothing" exit of the collab room's
// binary sender was never executed. A client whose socket is past OPEN must receive no frames and must not crash the
// room; a client that is open must still receive its initial sync frame. One that is past OPEN before it joins is not let
// in at all (2026-12-22): its 'close' is over, so nothing would remove it again.

const OPEN = 1;
const CLOSED = 3;

function fakeSocket(readyState: number) {
  const sent: Array<string | Uint8Array> = [];
  const handlers = new Map<string, (...args: any[]) => void>();
  const socket: CollabSocket = {
    readyState,
    send: (data) => {
      sent.push(data);
    },
    close: () => {},
    ping: () => {},
    terminate: () => {},
    on: (event, listener) => {
      handlers.set(event, listener);
    },
    off: (event) => {
      handlers.delete(event);
    },
  };
  return { socket, sent, handlers };
}

test('a socket that is no longer open is sent nothing, an open one gets its initial sync frame', async () => {
  const app = buildApp();
  const uniq = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reg = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email: `closed-sock-${uniq}@example.com`, password: 'password123', name: 'Closed Socket' },
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const { accessToken, user } = JSON.parse(reg.body) as { accessToken: string; user: { id: string } };
  const headers = { authorization: `Bearer ${accessToken}` };
  const ws = JSON.parse((await app.inject({ method: 'GET', url: '/workspaces', headers })).body) as Array<{ id: string }>;
  const workspaceId = ws[0].id;
  const page = JSON.parse(
    (
      await app.inject({
        method: 'POST',
        url: '/pages',
        headers,
        payload: { workspaceId, title: 'Closed socket' },
      })
    ).body,
  ) as { id: string };

  const { credentialEpoch } = await checkCollabAccess(user.id, page.id);
  const join = (socket: CollabSocket) =>
    joinCollabRoom({ pageId: page.id, workspaceId, userId: user.id, userName: 'Closed Socket', canWrite: true, credentialEpoch, socket });

  try {
    const gone = fakeSocket(CLOSED);
    await join(gone.socket);
    assert.equal(getRoomClientCount(page.id), 0, 'a connection that is over is not let in');
    assert.equal(gone.sent.length, 0, 'nothing is sent to a socket that is not open');

    const open = fakeSocket(OPEN);
    await join(open.socket);
    assert.equal(getRoomClientCount(page.id), 1);
    const sent = open.sent.filter((m) => typeof m !== 'string').length;
    assert.ok(sent > 0, 'an open socket receives its initial sync frame');

    const syncStep1 = Buffer.from([0, 0, 1, 0]); // asks for the whole document
    open.handlers.get('message')!(syncStep1, true);
    assert.equal(open.sent.filter((m) => typeof m !== 'string').length, sent + 1);
    (open.socket as { readyState: number }).readyState = CLOSED; // its 'close' event is still to come
    open.handlers.get('message')!(syncStep1, true);
    assert.equal(open.sent.filter((m) => typeof m !== 'string').length, sent + 1, 'the closed socket is sent nothing more');
  } finally {
    await closeAllCollabRooms();
    await app.close();
  }
});
