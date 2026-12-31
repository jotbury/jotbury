import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAuth, withIdentity } from '../middleware/auth.ts';
import { byPerson, oneLimit } from '../rate-limit.ts';
import { clientFromEnv, HelixUnavailableError } from '../ai/helix.ts';
import {
  AI_ACTIONS,
  MAX_INPUT_CHARS,
  MAX_TRANSFORM_CHARS,
  TRANSFORM_ACTIONS,
  TRANSFORM_LANGUAGES,
  TRANSFORM_TONES,
  generate,
  generateAsk,
  generateTransform,
} from '../ai/actions.ts';
import { AiQuotaExceededError, consumeAiQuota } from '../ai/quota.ts';
import { MAX_QA_QUESTION_CHARS, askWorkspace } from '../ai/workspace-qa.ts';
import { ForbiddenError, NotFoundError, requireRole } from '../permissions.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { getClientIp } from '../client-ip.ts';

const generateSchema = z
  .object({
    action: z.enum(AI_ACTIONS),
    text: z.string().max(MAX_INPUT_CHARS).optional(),
    prompt: z.string().min(1).max(2000).optional(),
    workspaceId: z.string().trim().min(1),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'ask') {
      if (!val.prompt || val.prompt.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['prompt'],
          message: 'prompt is required for ask',
        });
      }
    } else if (!val.text || val.text.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text'],
        message: 'text is required',
      });
    }
  });

// AI is the most expensive operation (a 35B model on a shared GPU), so each person gets a tight limit for all its routes
// together, on top of the requests a day (ai/quota.ts) — a single user cannot burn the GPU.
const AI_MAX = 30;

export async function aiRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/ai/generate',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'AI', [AI_MAX, byPerson]),
    },
    async (req, reply) => {
      const p = generateSchema.safeParse(req.body);
      if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
      try {
        await withIdentity(req.userId!, async (tx) => {
          await requireRole(tx, req.userId!, p.data.workspaceId, 'ai.use');
          await consumeAiQuota(tx, req.userId!);
        });
        const client = clientFromEnv();
        const text =
          p.data.action === 'ask'
            ? await generateAsk(client, p.data.prompt!, p.data.text)
            : await generate(client, p.data.action, p.data.text!);
        return { text, action: p.data.action };
      } catch (e) {
        if (e instanceof AiQuotaExceededError) return reply.status(429).send({ error: e.message });
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof HelixUnavailableError) {
          return reply.status(502).send({ error: 'AI service unavailable', detail: e.message });
        }
        throw e;
      }
    },
  );

  const askWorkspaceSchema = z.object({
    workspaceId: z.string().trim().min(1),
    question: z.string().trim().min(1).max(MAX_QA_QUESTION_CHARS),
    pageId: z.string().trim().min(1).optional(),
  });

  app.post(
    '/ai/ask-workspace',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'AI', [AI_MAX, byPerson]),
    },
    async (req, reply) => {
      const p = askWorkspaceSchema.safeParse(req.body);
      if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
      try {
        await withIdentity(req.userId!, async (tx) => {
          await requireRole(tx, req.userId!, p.data.workspaceId, 'ai.use');
          await consumeAiQuota(tx, req.userId!);
        });

        const result = await askWorkspace(
          clientFromEnv(),
          req.userId!,
          p.data.workspaceId,
          p.data.question,
          p.data.pageId,
        );

        await audit({
          workspaceId: p.data.workspaceId,
          actorUserId: req.userId!,
          action: AUDIT_ACTIONS.AI_ASK,
          targetType: 'workspace',
          targetId: p.data.workspaceId,
          ip: getClientIp(req),
          requestId: req.requestId ?? null,
          meta: {
            sourceCount: result.sources.length,
            pageIds: result.sources.map((s) => s.pageId),
          },
        });

        return result;
      } catch (e) {
        if (e instanceof AiQuotaExceededError) return reply.status(429).send({ error: e.message });
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof HelixUnavailableError) {
          return reply.status(502).send({ error: 'AI service unavailable', detail: e.message });
        }
        throw e;
      }
    },
  );

  const transformSchema = z
    .object({
      workspaceId: z.string().trim().min(1),
      action: z.enum(TRANSFORM_ACTIONS),
      text: z.string().trim().min(1).max(MAX_TRANSFORM_CHARS),
      language: z.enum(TRANSFORM_LANGUAGES).optional(),
      tone: z.enum(TRANSFORM_TONES).optional(),
    })
    .superRefine((val, ctx) => {
      if (val.action === 'translate' && !val.language) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['language'],
          message: 'language is required for translate',
        });
      }
      if (val.action === 'tone' && !val.tone) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tone'],
          message: 'tone is required for tone',
        });
      }
    });

  app.post(
    '/ai/transform',
    {
      preHandler: [requireAuth],
      ...oneLimit(app, 'AI', [AI_MAX, byPerson]),
    },
    async (req, reply) => {
      const p = transformSchema.safeParse(req.body);
      if (!p.success) return reply.status(400).send({ error: 'invalid input', issues: p.error.issues });
      try {
        await withIdentity(req.userId!, async (tx) => {
          await requireRole(tx, req.userId!, p.data.workspaceId, 'ai.use');
          await consumeAiQuota(tx, req.userId!);
        });

        const text = await generateTransform(clientFromEnv(), p.data.action, p.data.text, {
          language: p.data.language,
          tone: p.data.tone,
        });

        await audit({
          workspaceId: p.data.workspaceId,
          actorUserId: req.userId!,
          action: AUDIT_ACTIONS.AI_TRANSFORM,
          targetType: 'workspace',
          targetId: p.data.workspaceId,
          ip: getClientIp(req),
          requestId: req.requestId ?? null,
          meta: {
            action: p.data.action,
            inputLength: p.data.text.length,
            ...(p.data.language ? { language: p.data.language } : {}),
            ...(p.data.tone ? { tone: p.data.tone } : {}),
          },
        });

        return { text, action: p.data.action };
      } catch (e) {
        if (e instanceof AiQuotaExceededError) return reply.status(429).send({ error: e.message });
        if (e instanceof NotFoundError) return reply.status(404).send({ error: 'workspace not found' });
        if (e instanceof ForbiddenError) return reply.status(403).send({ error: 'forbidden' });
        if (e instanceof HelixUnavailableError) {
          return reply.status(502).send({ error: 'AI service unavailable', detail: e.message });
        }
        throw e;
      }
    },
  );
}
