import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BODY_LIMIT } from './page-size.ts';

// A browser that sends the last words of a page may be gone at once: its tab was closed. Node then ends the request, and a
// body that nobody has read by then is lost, although all of it had arrived. Some things have to wait for the database before
// a body is read: whose request the limit counts (rate-limit.ts), and whether somebody may send a whole page
// (document-body.ts). So a small JSON body is taken into memory from the first moment, and the parser gets it from there.
// Who is asked, counted and refused, and when, is the same as without this.

/**
 * When so many bytes wait here, of all requests together, no more is read: of each further request only the piece that is
 * being read (up to 64 kB, and Node holds as much of every open request anyway). The rest stays with its sender until the
 * parser wants it, as without this: it can be lost, but nobody can fill the memory.
 */
export const MAX_WAITING_BYTES = 16 * BODY_LIMIT;

/** What a piece of a body costs besides its bytes: somebody may send them one at a time. */
const PIECE = 256;
let waiting = 0;
export const bytesWaiting = (): number => waiting; // for tests

const bodyOf = new WeakMap<FastifyRequest, Readable>();

/** JSON whose length was announced, and is no more than its route takes. Node holds the sender to that length. */
function isSmallJson(request: FastifyRequest): boolean {
  const { method, headers } = request;
  return (
    method !== 'GET' && method !== 'HEAD' && !request.is404 &&
    request.mediaType === 'application/json' &&
    headers['transfer-encoding'] === undefined &&
    Number(headers['content-length']) <= Math.min(BODY_LIMIT, request.routeOptions.bodyLimit)
  );
}

/** What arrives of the body, kept from now on until somebody reads it. */
function takeIn({ raw }: FastifyRequest): Readable {
  let mine = 0;
  const body = new Readable({ highWaterMark: 0, read: () => void raw.resume() }); // 0: asks for more only when it is read
  const waitsNoMore = () => {
    waiting -= mine;
    mine = 0;
  };
  body.on('resume', waitsNoMore).on('close', waitsNoMore);
  body.on('error', () => {}); // before the parser listens it would end the server
  raw.on('data', (chunk: Buffer) => {
    body.push(chunk);
    if (body.readableFlowing) return;
    mine += chunk.length + PIECE;
    waiting += chunk.length + PIECE;
    if (waiting > MAX_WAITING_BYTES) raw.pause();
  });
  raw.on('end', () => body.push(null));
  raw.on('error', (error) => {
    if (raw.readableEnded) return; // it is all here
    body.read(); // empties it: something may still wait for the database, and hold on to it
    body.destroy(error);
  });
  return body;
}

/** To be called before anything else is added to the app. */
export function registerEarlyBody(app: FastifyInstance): void {
  app.addHook('onRequest', (request, _reply, done) => {
    if (isSmallJson(request)) bodyOf.set(request, takeIn(request));
    done();
  });
  app.addHook('preParsing', (request, _reply, payload, done) => done(null, bodyOf.get(request) ?? payload));
  // Answered, perhaps without having been parsed: whatever is here or still comes is thrown away.
  app.addHook('onSend', (request, _reply, _payload, done) => {
    bodyOf.get(request)?.resume();
    done();
  });
}
