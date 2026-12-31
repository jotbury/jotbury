import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  register,
  login,
  refresh,
  changePassword,
  me,
  acceptInviteAndRegister,
  processForgotPassword,
  resetPassword,
  checkResetPasswordIpLimit,
  AuthError,
  ResetTokenInvalidError,
  InviteInvalidError,
  InviteAccountExistsError,
} from './service.ts';
import { endWaitingSignOuts, MAX_SIGN_OUT_WAIT_MS, signOut } from './sign-out.ts';
import { verifyAccessToken } from './tokens.ts';
import { requireAuth } from '../middleware/auth.ts';
import { auditGuestAccountAccept } from '../guests/service.ts';
import { guestsEnabled } from '../guests/config.ts';
import { audit, AUDIT_ACTIONS } from '../audit.ts';
import { getClientIp } from '../client-ip.ts';
import { helixBaseUrl } from '../ai/helix.ts';
import { byAddress, byNetwork, oneLimit } from '../rate-limit.ts';

const passwordSchema = z.string().min(8);

const registerSchema = z.object({
  email: z.string().email(),
  password: passwordSchema,
  name: z.string().min(1).max(200),
});
const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
const tokenSchema = z.object({ refreshToken: z.string().min(16) });
const logoutSchema = tokenSchema.extend({ inMs: z.number().int().min(0).max(MAX_SIGN_OUT_WAIT_MS).optional() });
const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: passwordSchema,
});
const acceptInviteSchema = z.object({
  token: z.string().min(8).max(200),
  name: z.string().trim().min(1).max(200),
  password: passwordSchema,
});
const forgotPasswordSchema = z.object({
  email: z.string().email(),
});
const resetPasswordSchema = z.object({
  token: z.string().min(1),
  newPassword: passwordSchema,
});

// Registration is CLOSED by default: a public app must not let strangers create accounts.
// It is open when AUTH_ALLOW_REGISTRATION=true (the one-time setup window, while the app is
// not yet publicly reachable) or in test mode (the suite registers freely). Setting it to
// "false" forces it closed in any mode (the closed-state test). When closed, the route
// answers a generic 404 — the same as any unknown route — so its existence is not revealed
// and no email address is enumerated.
function isRegistrationOpen(): boolean {
  const flag = process.env.AUTH_ALLOW_REGISTRATION;
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return process.env.NODE_ENV === 'test';
}

// Every route here has a tighter limit, counted for an address and never for a person: 30 a minute make login brute-force
// and registration spam impractical. Nobody opens a new count with one more account or sign-in.

function badInput(reply: FastifyReply, issues: z.ZodIssue[]) {
  return reply.status(400).send({ error: 'invalid input', issues });
}

function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 12);
}

function optionalUserId(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  try {
    return verifyAccessToken(header.slice('Bearer '.length)).sub;
  } catch {
    return null;
  }
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/auth/register', oneLimit(app, 'POST /auth/register', [30, byNetwork]), async (req, reply) => {
    if (!isRegistrationOpen()) return reply.code(404).send({ error: 'Not found' });
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      const res = await register(parsed.data.email, parsed.data.password, parsed.data.name);
      await audit({
        actorUserId: res.user.id,
        action: AUDIT_ACTIONS.AUTH_REGISTER,
        targetType: 'user',
        targetId: res.user.id,
        ip: getClientIp(req),
        requestId: req.requestId,
      });
      return res;
    } catch (e) {
      if (e instanceof AuthError) return reply.status(409).send({ error: e.message });
      throw e;
    }
  });

  app.post('/auth/login', oneLimit(app, 'POST /auth/login', [30, byNetwork]), async (req, reply) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      const res = await login(parsed.data.email, parsed.data.password, { ip: getClientIp(req), requestId: req.requestId });
      await audit({
        actorUserId: res.user.id,
        action: AUDIT_ACTIONS.AUTH_LOGIN_SUCCESS,
        targetType: 'user',
        targetId: res.user.id,
        ip: getClientIp(req),
        requestId: req.requestId,
      });
      return res;
    } catch (e) {
      if (e instanceof AuthError) {
        await audit({
          actorUserId: null,
          action: AUDIT_ACTIONS.AUTH_LOGIN_FAILURE,
          ip: getClientIp(req),
          requestId: req.requestId,
          meta: { emailHash: hashEmail(parsed.data.email) },
        });
        return reply.status(401).send({ error: e.message });
      }
      throw e;
    }
  });

  app.post('/auth/refresh', oneLimit(app, 'POST /auth/refresh', [30, byAddress], [120, byNetwork]), async (req, reply) => {
    const parsed = tokenSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      const res = await refresh(parsed.data.refreshToken);
      let actorUserId: string | null = null;
      try {
        actorUserId = verifyAccessToken(res.accessToken).sub;
      } catch {
        // leave null
      }
      await audit({
        actorUserId,
        action: AUDIT_ACTIONS.AUTH_REFRESH,
        targetType: actorUserId ? 'user' : null,
        targetId: actorUserId,
        ip: getClientIp(req),
        requestId: req.requestId,
      });
      return res;
    } catch (e) {
      if (e instanceof AuthError) return reply.status(401).send({ error: e.message });
      throw e;
    }
  });

  // Runs after the last request is answered and before the hook of the whole app, which saves the open pages. The database
  // is still there: its connections are closed after all of that, see shutdown.ts.
  app.addHook('onClose', endWaitingSignOuts);

  // Twice the limits of a renewal: "Log out" in the web app sends two requests, at the click and at the end.
  app.post('/auth/logout', oneLimit(app, 'POST /auth/logout', [60, byAddress], [240, byNetwork]), async (req, reply) => {
    const parsed = logoutSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    // Pen test 2026-11-30 L3: the logout ends the whole session (refresh-token family), and its open collab
    // sockets are closed right after the revoke commits, so a signed-out session cannot keep writing.
    if (await signOut(parsed.data.refreshToken, parsed.data.inMs)) {
      await audit({
        actorUserId: optionalUserId(req),
        action: AUDIT_ACTIONS.AUTH_LOGOUT,
        ip: getClientIp(req),
        requestId: req.requestId,
      });
    }
    return { ok: true };
  });

  // Change the caller's credential (forced first-login reset + later changes). requireAuth sets
  // req.userId from the access token; the service verifies the current credential before changing it.
  // Current user + reset status. The client calls this after a reload to decide reset-vs-app;
  // requireAuth allows this route for reset-scoped tokens (see RESET_ALLOWED_PATHS).
  app.get('/auth/me', { preHandler: [requireAuth] }, async (req, reply) => {
    try {
      const user = await me(req.userId!);
      // Guests (behind JOTBURY_GUESTS): the web app learns the capability here instead of probing /me/shared-pages.
      // With the flag off the response is unchanged.
      const answer = guestsEnabled() ? { user, guests: true } : { user };
      // Without an AI server the web app leaves out its ways into AI. With one the response is unchanged.
      return helixBaseUrl() ? answer : { ...answer, aiOff: true };
    } catch (e) {
      if (e instanceof AuthError) return reply.status(404).send({ error: e.message });
      throw e;
    }
  });

  app.post('/auth/change-password', {
    ...oneLimit(app, 'POST /auth/change-password', [30, byNetwork]),
    preHandler: [requireAuth],
  }, async (req, reply) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      // Revokes all prior refresh tokens and returns ONE fresh post-reset session (new tokens).
      const res = await changePassword(req.userId!, parsed.data.currentPassword, parsed.data.newPassword);
      await audit({
        actorUserId: req.userId!,
        action: AUDIT_ACTIONS.AUTH_PASSWORD_CHANGE,
        targetType: 'user',
        targetId: req.userId!,
        ip: getClientIp(req),
        requestId: req.requestId,
      });
      return res;
    } catch (e) {
      if (e instanceof AuthError) return reply.status(400).send({ error: e.message });
      throw e;
    }
  });

  app.post('/auth/accept-invite', oneLimit(app, 'POST /auth/accept-invite', [30, byNetwork]), async (req, reply) => {
    const parsed = acceptInviteSchema.safeParse(req.body);
    if (!parsed.success) return badInput(reply, parsed.error.issues);
    try {
      const res = await acceptInviteAndRegister(
        parsed.data.token,
        parsed.data.name,
        parsed.data.password,
      );
      if (res.kind === 'guest') {
        // A guest is not a member: the acceptance is audited through the guest-scoped function (no webhooks).
        await auditGuestAccountAccept(res.user.id, res.role).catch(() => undefined);
        return {
          user: res.user,
          accessToken: res.accessToken,
          refreshToken: res.refreshToken,
          workspaceId: null,
          role: res.role,
          guest: true,
        };
      }
      await audit({
        workspaceId: res.workspaceId,
        actorUserId: res.user.id,
        action: AUDIT_ACTIONS.INVITE_ACCEPT,
        targetType: 'invite',
        targetId: res.inviteId,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { role: res.role },
      });
      await audit({
        workspaceId: res.workspaceId,
        actorUserId: res.user.id,
        action: AUDIT_ACTIONS.MEMBER_ADD,
        targetType: 'user',
        targetId: res.user.id,
        ip: getClientIp(req),
        requestId: req.requestId,
        meta: { role: res.role },
      });
      return {
        user: res.user,
        accessToken: res.accessToken,
        refreshToken: res.refreshToken,
        workspaceId: res.workspaceId,
        role: res.role,
      };
    } catch (e) {
      if (e instanceof InviteInvalidError) {
        return reply.status(404).send({ error: 'invite not found' });
      }
      if (e instanceof InviteAccountExistsError) {
        return reply.status(409).send({ error: e.message, code: 'ACCOUNT_EXISTS' });
      }
      throw e;
    }
  });

  app.post('/auth/forgot-password', async (req, reply) => {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (parsed.success) {
      const ip = getClientIp(req);
      void processForgotPassword(parsed.data.email, ip);
    }
    return reply.status(200).send({ ok: true });
  });

  app.post('/auth/reset-password', async (req, reply) => {
    const ip = getClientIp(req);
    if (!checkResetPasswordIpLimit(ip)) {
      return reply.status(429).send({ error: 'too many requests' });
    }
    const body = (req.body ?? {}) as { token?: unknown; newPassword?: unknown };
    if (typeof body.token !== 'string' || body.token.length === 0) {
      return reply.status(400).send({ error: 'invalid or expired link' });
    }
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      return badInput(reply, parsed.error.issues);
    }
    try {
      const userId = await resetPassword(parsed.data.token, parsed.data.newPassword, { ip, requestId: req.requestId });
      await audit({
        actorUserId: userId,
        action: AUDIT_ACTIONS.AUTH_PASSWORD_CHANGE,
        targetType: 'user',
        targetId: userId,
        ip,
        requestId: req.requestId,
      });
      return reply.status(200).send({ ok: true });
    } catch (e) {
      if (e instanceof ResetTokenInvalidError) {
        return reply.status(400).send({ error: 'invalid or expired link' });
      }
      throw e;
    }
  });
}
