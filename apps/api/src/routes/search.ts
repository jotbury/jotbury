import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.ts';
import { NotFoundError } from '../pages/service.ts';
import { searchWorkspace } from '../search/service.ts';

const searchQuerySchema = z.object({
  workspaceId: z.string().min(1),
  q: z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1).max(100)),
  limit: z.preprocess(
    (v) => (v === undefined ? 20 : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(50),
  ),
  kind: z.enum(['page', 'row']).optional(),
  createdBy: z.string().uuid().optional(),
  teamspaceId: z.string().uuid().optional(),
  editedWithinDays: z.preprocess(
    (v) => (v === undefined ? undefined : typeof v === 'string' && v.trim() === '' ? NaN : Number(v)),
    z.number().int().min(1).max(365).optional(),
  ),
});

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

export async function searchRoutes(app: FastifyInstance): Promise<void> {
  app.get('/search', { preHandler: [requireAuth] }, async (req, reply) => {
    const parsed = searchQuerySchema.safeParse(req.query);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      const { kind, createdBy, teamspaceId, editedWithinDays } = parsed.data;
      const filters =
        kind !== undefined ||
        createdBy !== undefined ||
        teamspaceId !== undefined ||
        editedWithinDays !== undefined
          ? { kind, createdBy, teamspaceId, editedWithinDays }
          : undefined;
      const items = await searchWorkspace(
        req.userId!,
        parsed.data.workspaceId,
        parsed.data.q,
        parsed.data.limit,
        filters,
      );
      return { items };
    } catch (e) {
      if (e instanceof NotFoundError) {
        return reply.status(404).send({ error: 'workspace not found' });
      }
      throw e;
    }
  });
}
