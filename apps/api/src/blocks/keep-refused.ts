import type { FastifyReply, FastifyRequest } from 'fastify';
import { withIdentity } from '../middleware/auth.ts';
import { logWarn } from '../log.ts';
import { contentToStore } from './service.ts';

// The text of a save that is refused because of somebody else goes into the page history (rls.sql, section 41). Without it
// that text was only on the person's own screen, and lost when they closed the tab.
//   x-keep-as    a random id (UUID) that the browser makes for each question it may have to ask. One id is one entry in the
//                history, brought up to date. Without this header nothing is kept, and every answer is as before.
//   x-kept-before  the history may hold a text under that id already. Only then does a save that gets through look for a
//                second copy of it: an ordinary save costs nothing more than before.
//   x-keep-only  this "save" must never write the page, whatever else it says. It is always refused.
// Headers, because an older server refuses a guest's save with a field that it does not know.

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const wantsKeepOnly = (headers: Record<string, unknown>): boolean => headers['x-keep-only'] !== undefined;

function keepAs(req: FastifyRequest): string | null {
  const as = req.headers['x-keep-as'];
  return typeof as === 'string' && UUID.test(as) ? as : null;
}

/** The refused save: its text, and the page or the block it was for. */
export interface RefusedSave {
  pageId?: string;
  blockId?: string;
  type?: string;
  content?: unknown;
}

/** Answers a refused save. With `kept` when it was sent with an id: whether its text is safe on the server now. */
export async function refuseSave(req: FastifyRequest, reply: FastifyReply, status: 409 | 412, body: object, save: RefusedSave): Promise<FastifyReply> {
  const as = keepAs(req);
  return reply.status(status).send(as ? { ...body, kept: await keep(req.userId!, as, save) } : body);
}

/** In a transaction of its own, in which the database looks up once more whether this person may write the page. */
async function keep(userId: string, as: string, save: RefusedSave): Promise<boolean> {
  try {
    const { content } = save;
    if (typeof content !== 'string' || (save.type ?? 'doc') !== 'doc') return false;
    const doc = contentToStore('doc', content);
    return await withIdentity(userId, async (tx) => {
      const pageId = save.pageId ?? (await tx.block.findFirst({ where: { id: save.blockId, type: 'doc' }, select: { pageId: true } }))?.pageId;
      if (!pageId) return false;
      const [row] = await tx.$queryRaw<[{ kept: boolean }]>`SELECT public.keep_refused_text(${pageId}, ${doc}, ${as}) AS kept`;
      return row.kept;
    });
  } catch (error) {
    logWarn({ msg: 'text of a refused save not kept in the history', error: String(error) });
    return false;
  }
}

/** After a save that got through, when there was a question: takes its text out of the history where it is there twice. The save stands in any case. */
export async function saveStands(req: FastifyRequest, pageId: string): Promise<void> {
  const as = req.headers['x-kept-before'] === '1' ? keepAs(req) : null;
  if (!as) return;
  await withIdentity(req.userId!, (tx) => tx.$executeRaw`SELECT public.drop_kept_copy(${pageId}, ${as})`).catch((error: unknown) => {
    logWarn({ msg: 'second copy of a text left in the history', pageId, error: String(error) });
  });
}
