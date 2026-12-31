import { raceHook } from './race-hook.ts';
import { lockCredentials, lockCredentialsForRefreshToken } from './credential-lock.ts';
import type { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { sameNetwork } from '../client-ip.ts';
import { appAuthPrisma } from '../db.ts';
import { logError } from '../log.ts';
import { closeUserSockets } from '../collab/invalidate.ts';
import { getPublicBaseUrl, isMailConfigured, sendMail } from '../mail/mailer.ts';
import {
  notifyKind,
  notifyPasswordChanged,
  notifyRepeatedFailedSignins,
  withMailJobDeadline,
} from '../mail/notify.ts';
import { renderInviteAccepted, renderPasswordReset, renderWelcome } from '../mail/templates.ts';
import { withIdentity } from '../middleware/auth.ts';
import { GUESTS_SETTING_SQL, guestCap, guestsEnabled } from '../guests/config.ts';
import { isInstanceAdmin } from './instance-admin.ts';
import { hashPassword, verifyPassword } from './password.ts';
import {
  generatePasswordResetToken,
  generateRefreshToken,
  hashPasswordResetToken,
  hashRefreshToken,
  signAccessToken,
} from './tokens.ts';

const ACCESS_TTL_SEC = 15 * 60; // 15 min
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 min
const RESET_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_RESET_MAILS_PER_USER_PER_HOUR = 3;
const MAX_FORGOT_REQUESTS_PER_IP_PER_HOUR = 10;
const MAX_RESET_ATTEMPTS_PER_IP_PER_HOUR = 10;
const MAX_RATE_KEYS = 10_000;
/** So long after its first use a renewal whose answer got lost is accepted once more: see refresh(). */
export const REPEAT_RENEWAL_MS = 10_000;

export class AuthError extends Error {}
export class ResetTokenInvalidError extends Error {
  constructor() {
    super('invalid or expired link');
  }
}
export class InviteInvalidError extends Error {
  constructor() {
    super('invite not found');
  }
}
export class InviteAccountExistsError extends Error {
  constructor() {
    super('An account with this email already exists. Please sign in to accept this invite.');
  }
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  mustChangePassword: boolean;
  instanceAdmin: boolean;
}

export interface AuthResult {
  user: AuthUser;
  accessToken: string;
  refreshToken: string;
}

function publicUser(u: { id: string; email: string; name: string; mustChangePassword: boolean }): AuthUser {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    mustChangePassword: u.mustChangePassword,
    instanceAdmin: isInstanceAdmin(u.email),
  };
}

async function issueRefresh(
  userId: string,
  db: Prisma.TransactionClient = appAuthPrisma,
  sessionId: string,
  id = randomUUID() as string,
): Promise<string> {
  const { token, hash } = generateRefreshToken();
  await db.refreshToken.create({
    data: { id, userId, tokenHash: hash, expiresAt: new Date(Date.now() + REFRESH_TTL_MS), sessionId },
  });
  return token;
}

/**
 * Starts a session, unless the account was disabled meanwhile or is no longer `as` the caller saw it (null). Disabling
 * takes the same lock and ends the sessions it finds. One added after that would be good again once the account is enabled.
 */
async function openSession(userId: string, sessionId: string, as: Prisma.UserWhereInput = {}): Promise<string | null> {
  return appAuthPrisma.$transaction(async (tx) => {
    await lockCredentials(tx, userId);
    const user = await tx.user.findFirst({ where: { ...as, id: userId, disabledAt: null }, select: { id: true } });
    return user ? issueRefresh(userId, tx, sessionId) : null;
  });
}

/**
 * Email identity is case-insensitive (audit WH-07): `Admin@x` and `admin@x` are one address. Looked up with a
 * plain lower() comparison rather than a LIKE-style match so `_` and `%` in an address are never wildcards.
 * Accounts stored before this rule keep their original spelling and are still found.
 */
async function findUserByEmail(email: string) {
  const rows = await appAuthPrisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM users WHERE lower(email) = lower(${email.trim()}) ORDER BY created_at ASC LIMIT 1`;
  return rows[0] ? appAuthPrisma.user.findUnique({ where: { id: rows[0].id } }) : null;
}

/**
 * Ends every API token the account created, personal and connection tokens alike, in every workspace including ones the
 * account has left (audit WH-13, pen-test run-5). Called by a forgot-password reset and by a FORCED password change only;
 * a voluntary change keeps the tokens (WH-13 decision, 2026-12-18). Runs through the auth-role definer function, which refuses unless
 * this transaction holds the account's credential lock, so call it only after lockCredentials(tx, userId).
 */
async function revokeApiTokens(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRawUnsafe(`SELECT public.revoke_user_api_tokens($1)`, userId);
}

export async function register(rawEmail: string, password: string, name: string): Promise<AuthResult> {
  const email = rawEmail.trim().toLowerCase();
  const existing = await findUserByEmail(email);
  if (existing) throw new AuthError('registration failed'); // generic: no user enumeration
  const passwordHash = await hashPassword(password);

  // Create the user, then bootstrap their personal workspace + owner membership
  // via the trusted DB function (runs as the table owner, so the auth role needs
  // no INSERT on workspace tables). If bootstrap fails, compensate by deleting the
  // just-created user row so a retry of the same registration works.
  const user = await appAuthPrisma.user.create({ data: { email, passwordHash, name } });
  try {
    if (process.env.NODE_ENV === 'test' && process.env.TEST_FAIL_WORKSPACE_BOOTSTRAP === '1') {
      throw new Error('forced workspace bootstrap failure');
    }
    await appAuthPrisma.$queryRawUnsafe(`SELECT public.bootstrap_user_workspace($1, $2)`, user.id, name);
  } catch (err) {
    await appAuthPrisma.$queryRawUnsafe(`SELECT public.compensate_failed_registration($1)`, user.id).catch(() => {});
    throw err;
  }

  // Pen test 2026-11-30 L3: registration starts a new session (refresh-token family).
  const sid = randomUUID();
  await raceHook('register:created');
  const refreshToken = await openSession(user.id, sid);
  if (refreshToken === null) throw new AuthError('registration failed');
  return {
    user: publicUser(user),
    accessToken: signAccessToken(
      { sub: user.id, email: user.email, resetPending: user.mustChangePassword, cv: user.credentialVersion, sid },
      ACCESS_TTL_SEC,
    ),
    refreshToken,
  };
}

// A fixed argon2id hash (of a random string, same params as hashPassword). login() verifies
// against it when the email is unknown, so the known-email and unknown-email paths pay the
// same argon2 cost — an attacker cannot tell which emails exist by timing the response.
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$MzEVS597eJAWlsHRp+ilxg$uZjdOho6djGTfysrXky7Pg1z0ueNFOhbQQ+mf7rR+o8';

const FAILED_SIGNIN_WINDOW_MS = 15 * 60 * 1000;
const FAILED_SIGNIN_COOLDOWN_MS = 60 * 60 * 1000;
const FAILED_SIGNIN_THRESHOLD = 5;
const MAX_FAILED_SIGNIN_KEYS = 10_000;

interface FailedSigninBucket {
  attempts: number[];
  lastNotifiedAt: number | null;
}

const failedSigninBuckets = new Map<string, FailedSigninBucket>();

function hashFailedSigninEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

function cooldownIsActive(entry: FailedSigninBucket, now: number): boolean {
  return entry.lastNotifiedAt !== null && now - entry.lastNotifiedAt < FAILED_SIGNIN_COOLDOWN_MS;
}

// Makes room for `incomingKey`. Returns false when the map is full of buckets that all hold an
// active notify cooldown: those are never evicted (evicting one would let an attacker flooding
// unknown emails reset a victim's 1-hour cooldown), so the new key is simply not tracked.
function pruneFailedSigninBuckets(now: number, incomingKey: string): boolean {
  if (failedSigninBuckets.has(incomingKey) || failedSigninBuckets.size < MAX_FAILED_SIGNIN_KEYS) {
    return true;
  }
  const attemptCutoff = now - FAILED_SIGNIN_WINDOW_MS;
  for (const [k, entry] of failedSigninBuckets) {
    const freshAttempts = entry.attempts.filter((t) => t > attemptCutoff);
    if (freshAttempts.length === 0 && !cooldownIsActive(entry, now)) {
      failedSigninBuckets.delete(k);
    } else if (freshAttempts.length !== entry.attempts.length) {
      failedSigninBuckets.set(k, { attempts: freshAttempts, lastNotifiedAt: entry.lastNotifiedAt });
    }
  }
  while (failedSigninBuckets.size >= MAX_FAILED_SIGNIN_KEYS) {
    let victim: string | undefined;
    for (const [k, entry] of failedSigninBuckets) {
      if (!cooldownIsActive(entry, now)) {
        victim = k;
        break;
      }
    }
    if (victim === undefined) return false;
    failedSigninBuckets.delete(victim);
  }
  return true;
}

export function recordFailedSignin(email: string, now = Date.now()): boolean {
  const key = hashFailedSigninEmail(email);
  if (!pruneFailedSigninBuckets(now, key)) return false;
  const existing = failedSigninBuckets.get(key);
  const attemptCutoff = now - FAILED_SIGNIN_WINDOW_MS;
  const attempts = (existing?.attempts ?? []).filter((t) => t > attemptCutoff);
  attempts.push(now);

  let lastNotifiedAt = existing?.lastNotifiedAt ?? null;
  const cooldownActive = lastNotifiedAt !== null && now - lastNotifiedAt < FAILED_SIGNIN_COOLDOWN_MS;
  const shouldNotify = attempts.length >= FAILED_SIGNIN_THRESHOLD && !cooldownActive;
  if (shouldNotify) {
    lastNotifiedAt = now;
  }

  failedSigninBuckets.delete(key);
  failedSigninBuckets.set(key, { attempts, lastNotifiedAt });
  return shouldNotify;
}

export function resetFailedSigninTracker(): void {
  failedSigninBuckets.clear();
}

export function getFailedSigninTrackerSize(): number {
  return failedSigninBuckets.size;
}

// Durable per-account lockout (table signin_lockouts, one row per existing account at most).
// 10 failed password attempts within a 15 minute window lock the account for 15 minutes. While locked the
// sign-in answers exactly like a wrong password, even when the password is right. Failures while locked are not
// counted, so an attacker cannot extend a lock; the lock ends on its own.
export const LOCKOUT_THRESHOLD = 10;
export const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
// A user id that never exists: unknown emails run the same lock read as known ones (no timing difference).
const NO_USER_ID = '00000000-0000-0000-0000-000000000000';

export interface RequestContext {
  ip?: string | null;
  requestId?: string | null;
}

export interface LoginTiming {
  /** Milliseconds clock (monotonic in production). */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface LoginOptions extends RequestContext {
  /** Injectable clock for tests; production uses the current time. */
  now?: Date;
  /** Injectable timer for the rejection floor; production uses performance.now and setTimeout. */
  timing?: LoginTiming;
}

const DEFAULT_LOGIN_TIMING: LoginTiming = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Minimum time a REJECTED sign-in takes, measured from the start of the attempt (env LOGIN_REJECT_FLOOR_MS,
 * default 400, clamped to 100..2000). Rejections for wrong password, unknown email, disabled and locked accounts
 * differ in database work (only an existing unlocked account is written), so they are all padded to this floor and
 * latency sampling cannot tell them apart. Successful sign-ins are not padded.
 */
export function loginRejectFloorMs(): number {
  const n = Number(process.env.LOGIN_REJECT_FLOOR_MS);
  if (!Number.isFinite(n) || process.env.LOGIN_REJECT_FLOOR_MS === undefined || process.env.LOGIN_REJECT_FLOOR_MS === '') return 400;
  return Math.min(2000, Math.max(100, Math.round(n)));
}

/**
 * The one database call every login attempt makes after the password check (rls.sql: signin_lockout_step). It checks
 * the lock, counts the failure or clears the counter on success, and writes the lock audit row, all in one atomic
 * statement. Rejected attempts for unknown, disabled, locked and wrong-password accounts issue this identical call;
 * only an existing, enabled, unlocked account is ever written. Returns true when the sign-in may proceed.
 */
async function lockoutStep(userId: string, passwordOk: boolean, now: Date, ctx: RequestContext): Promise<boolean> {
  const rows = await appAuthPrisma.$queryRawUnsafe<{ allowed: boolean }[]>(
    `SELECT public.signin_lockout_step($1, $2, $3::timestamptz, $4::double precision, $5::integer, $6::double precision, $7, $8) AS allowed`,
    userId,
    passwordOk,
    now.toISOString(),
    LOCKOUT_WINDOW_MS / 1000,
    LOCKOUT_THRESHOLD,
    LOCKOUT_DURATION_MS / 1000,
    ctx.ip ?? null,
    ctx.requestId ?? null,
  );
  return rows[0].allowed;
}

type LockoutClearClient = Pick<typeof appAuthPrisma, '$queryRawUnsafe'>;

/** Removes the account's counter row and writes its audit row in the same call. Reports whether a lock was in force. */
async function clearLockout(
  client: LockoutClearClient,
  userId: string,
  actorUserId: string | null,
  reason: string,
  alwaysAudit: boolean,
  ctx: RequestContext,
): Promise<boolean> {
  const rows = await client.$queryRawUnsafe<{ was_locked: boolean }[]>(
    `SELECT public.signin_lockout_clear($1, $2, $3, $4, $5::timestamptz, $6, $7) AS was_locked`,
    userId,
    actorUserId,
    reason,
    alwaysAudit,
    new Date().toISOString(),
    ctx.ip ?? null,
    ctx.requestId ?? null,
  );
  return rows[0].was_locked;
}

/** Instance-admin clear: removes failures and any lock, audited either way. Returns true when a lock was in force. */
export async function clearSigninLockout(userId: string, actorUserId: string, ctx: RequestContext = {}): Promise<boolean> {
  return clearLockout(appAuthPrisma, userId, actorUserId, 'admin', true, ctx);
}

export async function login(email: string, password: string, opts: LoginOptions = {}): Promise<AuthResult> {
  const timing = opts.timing ?? DEFAULT_LOGIN_TIMING;
  const startedAt = timing.now();
  const rejected = async (): Promise<AuthError> => {
    const remaining = loginRejectFloorMs() - (timing.now() - startedAt);
    if (remaining > 0) await timing.sleep(remaining);
    return new AuthError('invalid credentials');
  };
  const now = opts.now ?? new Date();
  const user = await findUserByEmail(email);
  // Constant-cost path: always run argon2 (against the user's hash, or the dummy when the
  // email is unknown), so unknown vs known emails cannot be distinguished by timing.
  const ok = await verifyPassword(user ? user.passwordHash : DUMMY_PASSWORD_HASH, password);
  // Unknown emails run the same lookups and the same lockout call against an id that matches nothing.
  if (!user) await appAuthPrisma.user.findUnique({ where: { id: NO_USER_ID } });
  const allowed = await lockoutStep(user ? user.id : NO_USER_ID, ok, now, opts);
  if (!user || !allowed) {
    // Timing: the inline work here must not depend on whether the account exists. The notifier
    // is fire-and-forget and yields before doing any I/O or rendering, so a known and an unknown
    // email take the same path through login(); eligibility is only decided inside the job.
    const shouldNotify = recordFailedSignin(email);
    if (shouldNotify) {
      void notifyRepeatedFailedSignins({
        userId: user && user.disabledAt === null ? user.id : null,
        // The stored address for a known account, never the text typed at the sign-in form.
        email: user ? user.email : email,
      });
    }
    throw await rejected();
  }
  failedSigninBuckets.delete(hashFailedSigninEmail(email));
  await raceHook('login:verified');
  // Issue the session under the credential lock, and only while the password verified above is still the stored one:
  // a change or reset that landed in between must not be outlived by a session opened with the old password. An account
  // that was disabled in between gets the answer of a disabled account, in the same time.
  // Pen test 2026-11-30 L3: login starts a new session (refresh-token family).
  const sid = randomUUID();
  const issued = await openSession(user.id, sid, { passwordHash: user.passwordHash, credentialVersion: user.credentialVersion });
  if (issued === null) throw await rejected();
  return {
    user: publicUser(user),
    accessToken: signAccessToken(
      { sub: user.id, email: user.email, resetPending: user.mustChangePassword, cv: user.credentialVersion, sid },
      ACCESS_TTL_SEC,
    ),
    refreshToken: issued,
  };
}

/**
 * Ends refresh tokens on purpose (logout, password change or reset, theft detected). They are also expired, so a
 * later use of one is an ordinary invalid token. Only a token spent by rotation stays unexpired: presenting that
 * one again is what reuse detection treats as theft (audit WH-06), and an old tab that tries a token the user
 * ended themselves must not take their new session down with it.
 */
export async function endRefreshTokens(userId: string, db: Prisma.TransactionClient = appAuthPrisma): Promise<void> {
  const now = new Date();
  await db.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, expiresAt: now } });
}

/**
 * Renews a sign-in: the token is spent and a new one takes its place.
 *
 * When the answer gets lost on the way, the browser still has the spent token and asks again. So the same renewal is
 * accepted once more, within REPEAT_RENEWAL_MS and only while the token it gave out has not been used. When that one
 * was ended on purpose (logout, new password, removed member), the session is over: refused, and no other session ends
 * for it. The first answer may have arrived after all, in another tab or after the second one, so its token stays good
 * until the next renewal: whichever of the two is used then ends the other. From then on the other one is a spent
 * token like any, and so whoever copied the token and renewed along with its owner is found at the next renewal at the
 * latest. All of it is in the database, so it also holds when the server restarts in between.
 */
export async function refresh(rawRefreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
  const tokenHash = hashRefreshToken(rawRefreshToken);
  // One transaction under the owner's credential lock: the token is read, rotated and replaced with no gap in which a
  // password change or reset could revoke the old token and then be outlived by the new one.
  const issued = await appAuthPrisma.$transaction(async (tx) => {
    await lockCredentialsForRefreshToken(tx, tokenHash);
    const stored = await tx.refreshToken.findUnique({ where: { tokenHash }, include: { user: true } });
    const now = new Date();
    if (!stored || stored.expiresAt < now || stored.user.disabledAt !== null) return null;
    const nextId = randomUUID();
    let session = stored.sessionId;
    if (stored.revokedAt === null) {
      await tx.refreshToken.update({ where: { id: stored.id }, data: { revokedAt: now, successorId: nextId } });
      // The other answer to a repeated renewal, if there was one.
      if (session) await tx.refreshToken.updateMany({ where: { sessionId: session, revokedAt: null }, data: { revokedAt: now } });
    } else {
      const next = stored.successorId === null ? null : await tx.refreshToken.findUnique({ where: { id: stored.successorId } });
      if (next?.revokedAt && next.expiresAt <= next.revokedAt) return null; // endRefreshTokens, logout, password reset
      const lost = next?.revokedAt === null && now.getTime() - stored.revokedAt.getTime() <= REPEAT_RENEWAL_MS ? next : null;
      // A spent token presented again means someone holds a copy: end every session of the account (audit WH-06).
      // Returned rather than thrown so the revocation commits. Concurrent uses of one token are serialised by the lock.
      if (!lost) {
        await endRefreshTokens(stored.userId, tx);
        return null;
      }
      session = lost.sessionId; // not that of the spent token: from before there were sessions, it has none
      await tx.refreshToken.update({ where: { id: stored.id }, data: { successorId: null } });
    }
    await raceHook('refresh:claimed');
    // Pen test 2026-11-30 L3: rotation carries the session id to the new row and the new access token, so the
    // session (not the individual token) is the unit of sign-out. A pre-change row has none: start one.
    const sid = session ?? randomUUID();
    const accessToken = signAccessToken(
      {
        sub: stored.user.id,
        email: stored.user.email,
        resetPending: stored.user.mustChangePassword,
        cv: stored.user.credentialVersion,
        sid,
      },
      ACCESS_TTL_SEC,
    );
    return { accessToken, refreshToken: await issueRefresh(stored.userId, tx, sid, nextId) };
  });
  if (!issued) throw new AuthError('invalid refresh token');
  return issued;
}

/**
 * Pen test 2026-11-30 L3: a logout ends the WHOLE session (refresh-token family) of the presented token, not just
 * that one row — the 15-minute access token, ticket minting and open sockets are all keyed to the session, so they
 * die with it. Returns the session id (or null when the token is unknown/already ended, or predates sessions) so
 * the caller can close the session's open collab sockets after the revoke commits.
 */
export async function logout(rawRefreshToken: string): Promise<string | null> {
  const tokenHash = hashRefreshToken(rawRefreshToken);
  // Under the same credential lock as refresh(): a rotation in flight either committed first (its new row is seen
  // and revoked here) or runs after and finds its token revoked. Without the lock, the UPDATE below cannot see a
  // row the rotation inserts concurrently, and the session would survive the logout (review of the L3 fix).
  return appAuthPrisma.$transaction(async (tx) => {
    await lockCredentialsForRefreshToken(tx, tokenHash);
    const stored = await tx.refreshToken.findUnique({ where: { tokenHash } });
    if (!stored) return null;
    const now = new Date();
    if (stored.sessionId) {
      // The whole session ends, even when the presented token was already spent by a rotation: signing out of a
      // session must not depend on which of its tokens the client still holds.
      await tx.refreshToken.updateMany({
        where: { sessionId: stored.sessionId, revokedAt: null },
        data: { revokedAt: now, expiresAt: now },
      });
      return stored.sessionId;
    }
    // Pre-change row: no session to end, revoke only this one.
    if (stored.revokedAt === null) {
      await tx.refreshToken.update({ where: { id: stored.id }, data: { revokedAt: now, expiresAt: now } });
    }
    return null;
  });
}

/**
 * Pen test 2026-11-30 L3: a session is LIVE while some row of its family is unrevoked and unexpired. Rotation
 * revokes the old row and inserts the new one in one transaction, so a live session is never briefly dead. One
 * indexed lookup (refresh_tokens_session_live_idx) per authenticated request.
 */
export async function sessionIsLive(sid: string): Promise<boolean> {
  const rows = await appAuthPrisma.$queryRaw<{ n: number }[]>`
    SELECT 1 AS n FROM refresh_tokens
    WHERE session_id = ${sid}::uuid AND revoked_at IS NULL AND expires_at > (now() AT TIME ZONE 'UTC')
    LIMIT 1`;
  return rows.length > 0;
}

// Change the caller's credential — used for the forced first-login reset and for later changes.
// Verifies the current credential, rejects reuse, sets a fresh hash, clears the forced-reset flag,
// revokes every existing refresh token (so any session logged in with the old/default credential
// loses renewable access immediately), and returns ONE fresh post-reset session.
// API tokens (WH-13, the owner's decision 2026-12-18): ended only when this is the FORCED change (the account was
// reset-pending: first login after an admin reset or account creation), because then the old credential was known to
// someone else. A voluntary change keeps them; a user who suspects a leak revokes them in Settings or uses forgot-password.
export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
): Promise<AuthResult> {
  const user = await appAuthPrisma.user.findUnique({ where: { id: userId } });
  if (!user || user.disabledAt !== null) throw new AuthError('not found');
  const ok = await verifyPassword(user.passwordHash, currentPassword);
  if (!ok) throw new AuthError('current password is incorrect');
  if (newPassword === currentPassword) {
    throw new AuthError('new password must be different from the current one');
  }
  await raceHook('change:verified');
  const passwordHash = await hashPassword(newPassword);
  // Under the credential lock, and only while the password verified above is still the stored one (a reset in between
  // wins) and the account is enabled (see openSession). The version moves in the same statement as the hash, so no access
  // token issued before the change outlives it; every refresh token is revoked and the one new session is issued in the
  // same transaction.
  // Pen test 2026-11-30 L3: the change starts the ONE fresh session it returns.
  const sid = randomUUID();
  const refreshToken = await appAuthPrisma.$transaction(async (tx) => {
    await lockCredentials(tx, userId);
    const updated = await tx.user.updateMany({
      where: { id: userId, passwordHash: user.passwordHash, credentialVersion: user.credentialVersion, disabledAt: null },
      data: { passwordHash, mustChangePassword: false, credentialVersion: { increment: 1 } },
    });
    if (updated.count !== 1) return null;
    await endRefreshTokens(userId, tx);
    // Forced change only (see above). Same transaction and lock: a token request racing this change either committed
    // first (revoked here) or is refused by its own credential_version check under the same lock. The flag read before
    // the transaction is still current: the update above matched the same hash and credential_version, and everything
    // that sets the flag (admin reset) also moves one of them.
    if (user.mustChangePassword) await revokeApiTokens(tx, userId);
    return issueRefresh(userId, tx, sid);
  });
  if (refreshToken === null) throw new AuthError('current password is incorrect');
  // Pen test 2026-11-29 L2: close the user's collab sockets now that the old credential is dead, before the
  // response returns, so a stale socket cannot keep writing until its next access recheck.
  closeUserSockets(userId, 'credentials changed');
  await notifyPasswordChanged(userId);
  return {
    user: publicUser({ id: user.id, email: user.email, name: user.name, mustChangePassword: false }),
    accessToken: signAccessToken(
      { sub: userId, email: user.email, resetPending: false, cv: user.credentialVersion + 1, sid },
      ACCESS_TTL_SEC,
    ),
    refreshToken,
  };
}

// Current user + reset status, for the client to decide (after a reload) whether to show the
// forced-reset screen. Protected by requireAuth, which itself allows this route for reset-scoped
// tokens (see middleware/auth.ts).
export async function me(userId: string): Promise<AuthUser> {
  const user = await appAuthPrisma.user.findUnique({ where: { id: userId } });
  if (!user || user.disabledAt !== null) throw new AuthError('not found');
  return publicUser(user);
}

export interface AcceptInviteAuthResult extends AuthResult {
  workspaceId: string;
  role: string;
  inviteId: string;
  /** 'guest' when the invite made the new account a guest of one page (no membership). */
  kind: string;
}

// Atomic single-use invite acceptance that creates the account in one step.
// The email comes strictly from the invite row (never chosen by the caller).
// mustChangePassword stays false because the invitee chooses their own password.
export async function acceptInviteAndRegister(
  token: string,
  name: string,
  password: string,
): Promise<AcceptInviteAuthResult> {
  const cleanName = name.trim();
  const passwordHash = await hashPassword(password);

  let row: {
    user_id: string;
    email: string;
    name: string;
    workspace_id: string;
    role: string;
    invite_id: string;
    kind: string;
  };
  try {
    type ClaimRow = {
      user_id: string;
      email: string;
      name: string;
      workspace_id: string;
      role: string;
      invite_id: string;
      kind: string;
    };
    const claimSql = `SELECT user_id, email, name, workspace_id, role, invite_id, kind
         FROM public.claim_invite_and_create_user($1, $2, $3)`;
    // Guests: a guest invite is only claimable while the flag is on (the database checks app.guests_enabled).
    const rows = guestsEnabled()
      ? await appAuthPrisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(GUESTS_SETTING_SQL, String(guestCap()));
          return tx.$queryRawUnsafe<ClaimRow[]>(claimSql, token, cleanName, passwordHash);
        })
      : await appAuthPrisma.$queryRawUnsafe<ClaimRow[]>(claimSql, token, cleanName, passwordHash);
    if (!rows[0]) throw new InviteInvalidError();
    row = rows[0];
  } catch (err) {
    if (err instanceof InviteInvalidError) throw err;
    const msg = err instanceof Error ? err.message : '';
    const meta = (err as { meta?: { code?: string; message?: string } })?.meta;
    const pgCode = meta?.code ?? (err as { code?: string })?.code ?? '';
    if (pgCode === '23505' || msg.includes('account_exists') || meta?.message?.includes('account_exists')) {
      throw new InviteAccountExistsError();
    }
    if (pgCode === 'P0002' || msg.includes('invalid_invite') || meta?.message?.includes('invalid_invite')) {
      throw new InviteInvalidError();
    }
    throw err;
  }

  // Pen test 2026-11-30 L3: invite acceptance starts a new session (refresh-token family).
  const sid = randomUUID();
  await raceHook('invite:claimed');
  const refreshToken = await openSession(row.user_id, sid);
  if (refreshToken === null) throw new InviteInvalidError();

  if (row.kind !== 'account' && row.kind !== 'guest') {
    let inviterUserId: string | null = null;
    try {
      const inviterRows = await withIdentity(row.user_id, (tx) =>
        tx.$queryRawUnsafe<{ inviter_id: string | null }[]>(
          `SELECT public.get_accepted_invite_inviter($1) AS inviter_id`,
          token,
        ),
      );
      inviterUserId = inviterRows[0]?.inviter_id ?? null;
    } catch {
      // Never fail invite registration if inviter lookup fails.
    }

    if (inviterUserId) {
      await notifyKind({
        kind: 'invite_accepted',
        recipientUserId: inviterUserId,
        actorUserId: row.user_id,
        workspaceId: row.workspace_id,
        render: ({ baseUrl, preferencesLink, actorName, workspaceName }) =>
          renderInviteAccepted({
            memberName: actorName,
            workspaceName,
            link: `${baseUrl}/`,
            preferencesLink,
          }),
      });
    }
  }

  if (row.kind !== 'guest') await notifyKind({
    kind: 'welcome',
    recipientUserId: row.user_id,
    actorUserId: row.user_id,
    workspaceId: row.workspace_id,
    render: ({ baseUrl, preferencesLink, recipientName, workspaceName }) =>
      renderWelcome({
        userName: recipientName,
        workspaceName,
        link: `${baseUrl}/`,
        preferencesLink,
      }),
  });

  return {
    user: publicUser({
      id: row.user_id,
      email: row.email,
      name: row.name,
      mustChangePassword: false,
    }),
    accessToken: signAccessToken(
      // claim_invite_and_create_user always creates a new account, whose credential_version is the default 0.
      { sub: row.user_id, email: row.email, resetPending: false, cv: 0, sid },
      ACCESS_TTL_SEC,
    ),
    refreshToken,
    workspaceId: row.workspace_id,
    role: row.role,
    inviteId: row.invite_id,
    kind: row.kind,
  };
}

const forgotIpBuckets = new Map<string, number[]>();
const resetIpBuckets = new Map<string, number[]>();

export function resetPasswordResetRateLimiters(): void {
  forgotIpBuckets.clear();
  resetIpBuckets.clear();
}

function pruneAndCapRateBuckets(buckets: Map<string, number[]>, cutoff: number, incomingKey: string): void {
  if (buckets.has(incomingKey) || buckets.size < MAX_RATE_KEYS) {
    return;
  }
  for (const [k, stamps] of buckets) {
    const fresh = stamps.filter((t) => t > cutoff);
    if (fresh.length === 0) buckets.delete(k);
    else buckets.set(k, fresh);
  }
  while (buckets.size >= MAX_RATE_KEYS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey === undefined) break;
    buckets.delete(oldestKey);
  }
}

function consumeIpRateLimit(buckets: Map<string, number[]>, address: string, maxPerHour: number): boolean {
  const ip = sameNetwork(address);
  const now = Date.now();
  const cutoff = now - RESET_WINDOW_MS;
  pruneAndCapRateBuckets(buckets, cutoff, ip);
  const existing = (buckets.get(ip) ?? []).filter((t) => t > cutoff);
  if (existing.length >= maxPerHour) {
    buckets.delete(ip);
    buckets.set(ip, existing);
    return false;
  }
  existing.push(now);
  buckets.delete(ip);
  buckets.set(ip, existing);
  return true;
}

export function checkResetPasswordIpLimit(ip: string): boolean {
  return consumeIpRateLimit(resetIpBuckets, ip, MAX_RESET_ATTEMPTS_PER_IP_PER_HOUR);
}

function extractSafeCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/i.test(code)) {
      return code;
    }
  }
  return 'UNKNOWN';
}

// Detached background work for POST /auth/forgot-password. Must never reject.
export async function processForgotPassword(email: string, ip: string): Promise<void> {
  try {
    if (!consumeIpRateLimit(forgotIpBuckets, ip, MAX_FORGOT_REQUESTS_PER_IP_PER_HOUR)) {
      return;
    }
    if (!isMailConfigured()) return;
    const baseUrl = getPublicBaseUrl();
    if (!baseUrl) return;

    const user = await appAuthPrisma.user.findFirst({
      where: { email: { equals: email.trim(), mode: 'insensitive' } },
      select: { id: true, email: true, disabledAt: true },
    });
    if (!user || user.disabledAt !== null) return;

    const now = new Date();
    const windowStart = new Date(now.getTime() - RESET_WINDOW_MS);
    const expiresAt = new Date(now.getTime() + RESET_TOKEN_TTL_MS);
    const { token, hash } = generatePasswordResetToken();

    const created = await appAuthPrisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `SELECT pg_advisory_xact_lock(hashtext('pwreset:' || $1))`,
        user.id,
      );
      const recentCount = await tx.passwordResetToken.count({
        where: { userId: user.id, createdAt: { gte: windowStart } },
      });
      if (recentCount >= MAX_RESET_MAILS_PER_USER_PER_HOUR) {
        return false;
      }
      await tx.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await tx.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: hash,
          expiresAt,
        },
      });
      return true;
    });
    if (!created) return;

    const link = `${baseUrl}/reset-password#token=${token}`;
    const rendered = renderPasswordReset({ link, expiresAt, occurredAt: now });
    await withMailJobDeadline(() =>
      sendMail({
        to: user.email,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        template: 'password_reset',
        userId: user.id,
        workspaceId: null,
      }),
    );
  } catch (err) {
    logError({
      msg: 'forgot-password processing failed',
      code: extractSafeCode(err),
    });
  }
}

export async function resetPassword(rawToken: string, newPassword: string, ctx: RequestContext = {}): Promise<string> {
  const tokenHash = hashPasswordResetToken(rawToken);
  const existing = await appAuthPrisma.passwordResetToken.findUnique({
    where: { tokenHash },
    select: { id: true, usedAt: true, expiresAt: true, user: { select: { disabledAt: true } } },
  });
  if (!existing || existing.usedAt !== null || existing.expiresAt <= new Date() || existing.user.disabledAt !== null) {
    throw new ResetTokenInvalidError();
  }

  const passwordHash = await hashPassword(newPassword);

  const userId = await appAuthPrisma.$transaction(async (tx) => {
    const now = new Date();
    const row = await tx.passwordResetToken.findUnique({
      where: { tokenHash },
      select: { id: true, userId: true, usedAt: true, expiresAt: true, user: { select: { disabledAt: true } } },
    });
    if (!row || row.usedAt !== null || row.expiresAt <= now || row.user.disabledAt !== null) {
      throw new ResetTokenInvalidError();
    }
    // Serialised with sign-in, refresh, password change and token creation for this account (credential-lock.ts).
    await lockCredentials(tx, row.userId);

    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) {
      throw new ResetTokenInvalidError();
    }

    await tx.passwordResetToken.updateMany({
      where: { userId: row.userId, usedAt: null },
      data: { usedAt: now },
    });
    // Same transaction as the new hash: every access token issued before the reset stops working with it.
    await tx.user.update({
      where: { id: row.userId },
      data: { passwordHash, mustChangePassword: false, credentialVersion: { increment: 1 } },
    });
    await tx.refreshToken.updateMany({
      where: { userId: row.userId, revokedAt: null },
      data: { revokedAt: now, expiresAt: now },
    });
    await revokeApiTokens(tx, row.userId);
    // A reset proves control of the mailbox: forget earlier failed sign-ins and end any lock. Same transaction as the
    // password change, so the audit row (written only when a lock was in force) and the new password stand or fall together.
    await clearLockout(tx, row.userId, null, 'password_reset', false, ctx);

    return row.userId;
  });

  // Pen test 2026-11-29 L2: a reset is a credential change too; close the user's collab sockets after commit.
  closeUserSockets(userId, 'credentials changed');
  await notifyPasswordChanged(userId);
  return userId;
}
