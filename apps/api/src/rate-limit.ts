import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyAccessToken, type AccessTokenPayload } from './auth/tokens.ts';
import { getClientIp, sameAddress, sameNetwork } from './client-ip.ts';
import { extractTicketFromSubprotocol, ownerOfCollabTicket } from './collab/tickets.ts';
import { liveAccount } from './middleware/auth.ts';

type Check = ReturnType<FastifyInstance['createRateLimit']>;
type Counted = Extract<Awaited<ReturnType<Check>>, { isAllowed: false }>; // the other kind: an allow list, which we have not

/** So many requests a minute, counted together by this key. */
type Limit = [max: number, key: (req: FastifyRequest) => string | Promise<string>];

export const byAddress = (req: FastifyRequest): string => sameAddress(getClientIp(req));
export const byNetwork = (req: FastifyRequest): string => sameNetwork(getClientIp(req));

type SignIn = Pick<AccessTokenPayload, 'sub' | 'cv' | 'sid'>;

/** The sign-in this request shows, its signature checked: an access token, or the ticket of a live editor that connects. */
function shownSignIn(req: FastifyRequest): SignIn | null {
  const header = req.headers.authorization;
  if (!header) return ownerOfCollabTicket(extractTicketFromSubprotocol(req.headers['sec-websocket-protocol']));
  try {
    return verifyAccessToken(header.replace(/^Bearer /, ''));
  } catch {
    return null; // no access token of ours, or an expired one
  }
}

/** Whether a sign-in still counts, asked at most once a second for each: a flood with one of them costs no more than that. */
const ASK_AGAIN_MS = 1000;
const asked = new Map<string, { at: number; live: Promise<boolean> }>(); // the oldest first
export const askedSignIns = (): number => asked.size; // for tests

function isLive(signIn: SignIn, req: FastifyRequest): Promise<boolean> {
  const now = performance.now();
  for (const [key, { at }] of asked) {
    if (now - at < ASK_AGAIN_MS) break;
    asked.delete(key);
  }
  const key = JSON.stringify([signIn.sub, signIn.cv, signIn.sid]);
  const known = asked.get(key);
  if (known) return known.live;
  const account = liveAccount(signIn);
  // The route need not ask again for this request, and only for this one. A body can take minutes to arrive, and the
  // sign-in can end meanwhile: then the route asks for itself.
  if (!('content-length' in req.headers || 'transfer-encoding' in req.headers)) req.askedAccount = account;
  const live = account.then(Boolean, () => false); // the database does not answer: the route will say so
  asked.set(key, { at: now, live });
  return live;
}

/**
 * Who asks: a signed-in person, wherever and however often they are signed in, or else the network the request comes
 * from. Only a sign-in with our signature that has not ended names a person. A missing, invented, expired or revoked one
 * counts for the network, so it neither opens a new count nor uses up the count of the person it names.
 */
export async function byPerson(req: FastifyRequest): Promise<string> {
  const signIn = shownSignIn(req);
  return signIn && (await isLive(signIn, req)) ? `person ${signIn.sub}` : `network ${byNetwork(req)}`;
}

/** The counters of each server, by route. */
const counters = new WeakMap<object, Map<string, Check[]>>();

/**
 * Limits per minute that a route shares with its twin under /api. Every route is registered at / and at
 * /api, and a `config.rateLimit` gives each of the two its own counter, so that twice as many requests get through.
 * Spread the result into the route's options. Like `config.rateLimit` it takes the place of the general limit on that
 * route, runs before anything else and answers with the same headers and text. No limits on this server (tests): none.
 * Of several limits the first that is exceeded refuses, and the ones after it do not count that request.
 */
export function oneLimit(app: FastifyInstance, route: string, ...limits: Limit[]) {
  if (!app.hasDecorator('createRateLimit')) return { onRequest: [] };
  const mine = counters.get(app.server) ?? new Map<string, Check[]>();
  counters.set(app.server, mine);
  const checks = mine.get(route) ??
    limits.map(([max, key]) => app.createRateLimit({ max, timeWindow: '1 minute', keyGenerator: key }));
  mine.set(route, checks);
  const onRequest = async (req: FastifyRequest, reply: FastifyReply) => {
    for (const [i, check] of checks.entries()) {
      const r = (await check(req)) as Counted;
      if (i > 0 && !r.isExceeded) continue; // the headers tell about the first limit, or about the one that refuses
      reply.header('x-ratelimit-limit', r.max).header('x-ratelimit-remaining', r.remaining).header('x-ratelimit-reset', r.ttlInSeconds);
      if (!r.isExceeded) continue;
      reply.header('retry-after', r.ttlInSeconds);
      throw Object.assign(new Error(`Rate limit exceeded, retry in ${r.ttlInSeconds} seconds`), { statusCode: 429 });
    }
  };
  return { config: { rateLimit: false as const }, onRequest: [onRequest] };
}
