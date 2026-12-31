import { finished, Transform, type Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { connectionOf } from './connections/v1-guard.ts';
import { requireKnownCaller } from './middleware/auth.ts';
import { BODY_LIMIT, DOCUMENT_BODY_LIMIT, partsCounter } from './page-size.ts';
import { RefusedInputError, shapedFor } from './request-input.ts';

type Hook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
/** Who sends a large page, and how long they wait after it before the next one. */
type Sender = { key: string; pauseSeconds: number };

/** Senders whose large page is being taken in, or was a moment ago. */
const busy = new Set<string>();

/**
 * For the options of a route that takes a whole page. `known` answers a caller who may not send one. It runs before a
 * large body is read (a preHandler such as requireAuth runs after) and after the rate limit. Once more than BODY_LIMIT has
 * arrived, `sender` must have no other such request under way: 20 at once took 2.6 GB of memory (measured 2026-12-22).
 */
export const wholePage = (known: Hook, sender: (request: FastifyRequest) => Sender) => ({
  bodyLimit: DOCUMENT_BODY_LIMIT,
  preParsing: [
    known,
    async (request: FastifyRequest, reply: FastifyReply, payload: Readable) => checked(payload, request, reply, sender),
  ],
});

/** As the guard for connections and then requireAuth will answer, once the body is there. */
async function known(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await connectionOf(request, reply);
  if (!reply.sent) await requireKnownCaller(request, reply);
}

/** wholePage for the routes behind requireAuth. */
export const wholePageOfCaller = wholePage(known, (request) => ({ key: `user:${request.userId}`, pauseSeconds: 0 }));

/**
 * The body, or the refusal of it. A refused body is dropped as it arrives and answered at its end: an answer in the
 * middle closes the connection, and a sender that is still sending sees a lost network and not the answer.
 */
function checked(payload: Readable, request: FastifyRequest, reply: FastifyReply, sender: (request: FastifyRequest) => Sender): Transform {
  const tooManyParts = partsCounter();
  let size = 0;
  let refusal: Error | null = null;
  const body = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const wasSmall = size <= BODY_LIMIT;
      size += chunk.length;
      if (refusal) return size > DOCUMENT_BODY_LIMIT ? done(refusal) : done();
      if (tooManyParts(chunk)) refusal = shapedFor(request, new RefusedInputError('request too deeply nested or too large'));
      else if (wasSmall && size > BODY_LIMIT) refusal = takeTurn(request, reply, sender(request));
      if (refusal) done();
      else done(null, chunk);
    },
    flush: (done) => done(refusal),
  });
  payload.on('error', (error) => body.destroy(error)); // the sender is gone
  return payload.pipe(body);
}

function takeTurn(request: FastifyRequest, reply: FastifyReply, { key, pauseSeconds }: Sender): Error | null {
  if (busy.has(key)) {
    reply.header('retry-after', String(Math.max(pauseSeconds, 2)));
    return shapedFor(request, new RefusedInputError('one large page at a time; try again in a moment', 429), 'rate_limited');
  }
  busy.add(key);
  finished(reply.raw, () => setTimeout(() => busy.delete(key), pauseSeconds * 1000).unref());
  return null;
}
