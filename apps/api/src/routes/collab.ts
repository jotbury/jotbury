import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';
import { sessionIsLive } from '../auth/service.ts';
import { checkCollabAccess } from '../collab/access.ts';
import { logWarn } from '../log.ts';
import {
  consumeCollabTicket,
  createCollabTicket,
  extractTicketFromSubprotocol,
  isUserBannedFromCollab,
} from '../collab/tickets.ts';
import {
  acquireCollabRuntime,
  getRoomClientCount,
  joinCollabRoom,
  MAX_CLIENTS_PER_PAGE,
  releaseCollabRuntime,
  releasePendingConnection,
  tryReservePendingConnection,
  type CollabSocket,
} from '../collab/rooms.ts';
import { restingFor } from '../collab/work-budget.ts';

const ticketBodySchema = z.object({
  pageId: z.string().uuid(),
});

function isCollabEnabled(): boolean {
  return process.env.COLLAB_ENABLED !== 'false';
}

function isOriginAllowed(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  // Browsers always send Origin on WebSocket upgrades; a missing or opaque ('null') Origin is a
  // non-browser client and must not be able to use a leaked ticket.
  if (!origin || origin === 'null') return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  const publicBase = process.env.PUBLIC_BASE_URL;
  if (publicBase) {
    try {
      const baseUrl = new URL(publicBase);
      return originUrl.origin === baseUrl.origin;
    } catch {
      return false;
    }
  }

  const host = req.headers.host;
  if (host && originUrl.host === host) {
    return true;
  }
  return false;
}

export async function collabRoutes(app: FastifyInstance): Promise<void> {
  acquireCollabRuntime(app);
  app.addHook('onClose', async () => {
    releaseCollabRuntime(app);
  });

  app.post(
    '/collab/ticket',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'POST /collab/ticket', [60, byPerson]),
    },
    async (req, reply) => {
      if (!isCollabEnabled()) {
        return reply.status(404).send({ error: 'not found' });
      }
      if (req.tokenId) {
        return reply.status(403).send({ error: 'api tokens cannot open collab sessions' });
      }
      const parsed = ticketBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }

      const { pageId } = parsed.data;
      const userId = req.userId!;

      if (isUserBannedFromCollab(pageId, userId)) {
        return reply.status(403).send({ error: 'collab temporarily suspended for this page' });
      }
      // Their edits needed too much of the server just now. The browser goes on over REST and tries again.
      const seconds = restingFor(userId);
      if (seconds > 0) {
        return reply.status(429).header('retry-after', seconds).send({ error: 'live editing is available again in a moment' });
      }

      const access = await checkCollabAccess(userId, pageId);
      if (!access.allowed) {
        return reply.status(404).send({ error: 'page not found' });
      }

      const { ticket, expiresIn } = createCollabTicket(userId, pageId, req.credentialVersion!, req.sessionId);
      return {
        ticket,
        expiresIn,
        readOnly: !access.canWrite,
      };
    },
  );

  app.get('/collab/:pageId', { websocket: true }, async (socket, req) => {
    const ws = socket as unknown as CollabSocket;
    const { pageId } = req.params as { pageId: string };

    // Clients send their sync step 1 immediately on open; buffer frames until the room handler is bound.
    const MAX_EARLY_BUFFER_BYTES = 256 * 1024;
    let earlyBytes = 0;
    const earlyMessages: Array<{ raw: Buffer | ArrayBuffer | Buffer[] | string; isBinary?: boolean }> = [];
    const bufferEarly = (raw: Buffer | ArrayBuffer | Buffer[] | string, isBinary?: boolean): void => {
      const msgBytes =
        typeof raw === 'string'
          ? Buffer.byteLength(raw, 'utf8')
          : Array.isArray(raw)
            ? raw.reduce((sum, b) => sum + b.byteLength, 0)
            : raw.byteLength;
      if (earlyMessages.length >= 32 || earlyBytes + msgBytes > MAX_EARLY_BUFFER_BYTES) {
        ws.close(4008, 'early buffer exceeded');
        return;
      }
      earlyBytes += msgBytes;
      earlyMessages.push({ raw, isBinary });
    };
    ws.on('message', bufferEarly);

    if (!isCollabEnabled()) {
      ws.close(4004, 'collab disabled');
      return;
    }

    if (!isOriginAllowed(req)) {
      ws.close(4003, 'origin not allowed');
      return;
    }

    if (!pageId || !z.string().uuid().safeParse(pageId).success) {
      ws.close(4000, 'invalid page id');
      return;
    }

    const rawTicket = extractTicketFromSubprotocol(req.headers['sec-websocket-protocol']);
    const consumed = consumeCollabTicket(rawTicket, pageId);
    if (!consumed) {
      ws.close(4001, 'invalid or expired ticket');
      return;
    }

    const { userId } = consumed;
    if (isUserBannedFromCollab(pageId, userId)) {
      ws.close(4003, 'collab temporarily suspended');
      return;
    }

    if (getRoomClientCount(pageId) >= MAX_CLIENTS_PER_PAGE) {
      ws.close(4008, 'room full');
      return;
    }

    const reserved = tryReservePendingConnection(userId);
    if (!reserved.ok) {
      ws.close(4008, reserved.reason);
      return;
    }

    try {
      const access = await checkCollabAccess(userId, pageId);
      if (!access.allowed || !access.workspaceId) {
        ws.close(4003, 'forbidden');
        return;
      }
      // A ticket minted before a password change or reset is refused: a stolen access token cannot open a socket that
      // starts after the account was recovered.
      if (access.credentialVersion !== consumed.credentialVersion) {
        ws.close(4001, 'invalid or expired ticket');
        return;
      }
      // Pen test 2026-11-30 L3: a ticket minted before a sign-out is refused the same way — the session it was
      // minted in was ended, so no socket may start from it. Tickets without a session (pre-change tokens) keep the
      // old behaviour.
      if (consumed.sessionId && !(await sessionIsLive(consumed.sessionId))) {
        ws.close(4001, 'invalid or expired ticket');
        return;
      }

      await joinCollabRoom({
        pageId,
        workspaceId: access.workspaceId,
        userId,
        userName: access.userName ?? 'Collaborator',
        canWrite: access.canWrite,
        credentialEpoch: access.credentialEpoch,
        sessionId: consumed.sessionId,
        guest: access.guest === true,
        socket: ws,
        earlyMessages,
        stopEarlyBuffer: () => ws.off('message', bufferEarly),
        pendingReserved: true,
      });
    } catch (err) {
      // The database, not the visitor: the browser tries again after 1013. The websocket plugin would only cut the
      // connection, without a word in the log.
      logWarn({ msg: 'collab join failed', pageId, error: String(err) });
      ws.close(1013, 'room unavailable');
    } finally {
      releasePendingConnection(userId);
    }
  });
}
