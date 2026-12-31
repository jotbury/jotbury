import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { logWarn, scrub } from '../log.ts';
import { byNetwork, oneLimit } from '../rate-limit.ts';

const MAX_BODY_BYTES = 8 * 1024; // 8 KB

const clientErrorSchema = z.object({
  message: z.string().min(1).max(300),
  stack: z.string().max(2000).optional(),
  url: z.string().max(300).optional(),
  ref: z.string().max(16).optional(),
});

function sanitizeUrlPath(input: string): string {
  // Anything after the first control character (CR/LF header-injection attempts) is dropped, not merely stripped.
  const raw = input.split(/[\x00-\x1f\x7f]/, 1)[0] ?? '';
  let pathOnly = raw;
  try {
    if (/^https?:\/\//i.test(raw)) {
      pathOnly = new URL(raw).pathname;
    } else {
      pathOnly = raw.split(/[?#]/, 1)[0] ?? '';
    }
  } catch {
    pathOnly = raw.split(/[?#]/, 1)[0] ?? '';
  }
  return scrub(pathOnly, 300);
}

export async function clientErrorRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/client-errors',
    {
      bodyLimit: MAX_BODY_BYTES,
      ...oneLimit(app, 'POST /client-errors', [10, byNetwork]),
    },
    async (req, reply) => {
      const parsed = clientErrorSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'invalid input', issues: parsed.error.issues });
      }
      const { message, stack, url, ref } = parsed.data;
      const frames = stack
        ? stack
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
            .slice(0, 8)
            .map((line) => scrub(line, 200))
        : undefined;

      const entry: Record<string, unknown> = {
        msg: 'client error',
        requestId: req.requestId,
        message: scrub(message, 300),
      };
      if (frames && frames.length > 0) entry.stack = frames;
      if (url) entry.url = sanitizeUrlPath(url);
      if (ref) entry.ref = ref;

      logWarn(entry);
      return reply.status(204).send();
    },
  );
}
