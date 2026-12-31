import type { Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/** A client that owes the stopping server a move (the rest of its request, or reading its answer) has this long for it. */
export const CLIENT_STALL_MS = 3_000;

/**
 * Keeps track of the server's connections, and returns the function that closes them all when the server stops.
 *
 * Needed because Node's own server.close() closes only the connections that are idle at that moment, and waits for the
 * others: one that becomes idle a moment later stays open until its keep-alive time is over (72 s), and one whose client
 * has gone silent for as long as the client likes. It also cuts off an answer that is written but not yet sent.
 *
 * Here, once the stop has begun: a connection without a request to answer is closed at once; one with a request, right
 * after its last byte has been sent; one whose client stalls, after CLIENT_STALL_MS (about three times that when it is
 * the answer it does not take: Node starts counting again as long as the system still accepts a few bytes). A request the
 * server itself is busy with is waited for: how long is up to the caller (SHUTDOWN_LIMITS, shutdown.ts).
 */
export function trackConnections(server: Server): () => Promise<void> {
  /** Every open connection, with the answers on it that are not completely sent yet. */
  const connections = new Map<Socket, Set<ServerResponse>>();
  /** Those of them that are WebSockets, or asked to be. */
  const upgraded = new Set<Socket>();
  /** Set once the stop has begun: called when the last connection is closed. */
  let allClosed: (() => void) | null = null;

  server.on('connection', (socket: Socket) => {
    if (allClosed) {
      socket.destroy();
      return;
    }
    connections.set(socket, new Set());
    socket.once('close', () => {
      connections.delete(socket);
      upgraded.delete(socket);
      if (connections.size === 0) allClosed?.();
    });
  });
  server.on('upgrade', (_req, socket: Socket) => upgraded.add(socket));
  server.on('request', (req, res) => {
    const unsent = connections.get(req.socket);
    unsent?.add(res);
    res.once('close', () => {
      unsent?.delete(res);
      if (allClosed && unsent?.size === 0) req.socket.destroySoon();
    });
  });

  return async () => {
    const done = new Promise<void>((resolve) => (allClosed = resolve));
    if (connections.size === 0) return;
    server.on('timeout', (socket: Socket) => {
      const [res] = connections.get(socket)!;
      if (res && serverIsBusyWith(res, socket)) socket.setTimeout(CLIENT_STALL_MS);
      else socket.destroy();
    });
    for (const [socket, unsent] of connections) {
      if (upgraded.has(socket)) continue;
      if (unsent.size === 0) socket.destroySoon();
      else socket.setTimeout(CLIENT_STALL_MS); // counts silence in both directions; the event above is its end
      // Tells the client not to send another request here. Only on the last answer: Node closes right after this one.
      const last = [...unsent].at(-1);
      if (last && !last.headersSent) last.setHeader('connection', 'close');
    }
    // A WebSocket gets its goodbye from the caller. The other end may be gone (a laptop asleep) and never answer it.
    const cutOff = setTimeout(() => {
      for (const socket of upgraded) socket.destroy();
    }, CLIENT_STALL_MS);
    await done;
    clearTimeout(cutOff);
  };
}

/** Asked when a connection has been silent in both directions for CLIENT_STALL_MS. */
function serverIsBusyWith(res: ServerResponse, socket: Socket): boolean {
  const restOfRequestMissing = !res.req.complete && res.req.readableLength === 0;
  const answerNotTaken = socket.writableLength > 0;
  // GET /mcp: stays open for messages that may never come. (A POST there also answers with a stream, but that one ends.)
  const eventStream = res.req.method === 'GET' && res.headersSent;
  return !restOfRequestMissing && !answerNotTaken && !eventStream;
}
