import jwt from 'jsonwebtoken';
import { createHash, randomBytes } from 'node:crypto';

export interface AccessTokenPayload {
  sub: string; // user id
  email: string;
  // True while the user's credential is pending a forced reset. The auth middleware scopes
  // such tokens to the reset endpoints only, so the reset cannot be bypassed client-side.
  resetPending: boolean;
  // The account's credential_version when the token was issued. requireAuth rejects the token once a password change
  // or reset has moved the stored value on. A token issued before this field existed has none and counts as 0.
  cv: number;
  // The session (refresh-token family) the token was issued for, pen test 2026-11-30 L3. requireAuth refuses the
  // token once the session was ended (logout revoked every live row of it). Tokens issued before this field
  // existed have none and keep today's behaviour (they expire within 15 minutes).
  sid?: string;
}

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === 'test') return 'test-only-secret-not-for-production';
  throw new Error('JWT_SECRET is not set');
}

// Short-lived access token (JWT), 15 min. Carries identity only; authorization
// (workspace membership) is re-checked server-side per request via the DB.
export function signAccessToken(payload: AccessTokenPayload, ttlSec: number): string {
  return jwt.sign(
    {
      sub: payload.sub,
      email: payload.email,
      resetPending: payload.resetPending,
      cv: payload.cv,
      // Included only when present, so pre-change callers produce byte-identical tokens.
      ...(payload.sid ? { sid: payload.sid } : {}),
    },
    secret(),
    { expiresIn: ttlSec },
  );
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const decoded = jwt.verify(token, secret()) as jwt.JwtPayload;
  if (typeof decoded.sub !== 'string') throw new Error('invalid access token');
  return {
    sub: decoded.sub,
    email: typeof decoded.email === 'string' ? decoded.email : '',
    resetPending: decoded.resetPending === true,
    cv: typeof decoded.cv === 'number' ? decoded.cv : 0,
    // Only a well-formed string counts: tokens issued before this change carry no sid at all.
    ...(typeof decoded.sid === 'string' ? { sid: decoded.sid } : {}),
  };
}

// Refresh tokens are long-lived and rotating. The DB stores a SHA-256 hash of the
// token (never the raw value), so a DB leak does not leak usable tokens.
export function generateRefreshToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  return { token, hash };
}

export function hashRefreshToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

// Password reset tokens are single-use, 30-minute tokens. Only the SHA-256 hash
// is stored in password_reset_tokens.
export function generatePasswordResetToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  return { token, hash };
}

export function hashPasswordResetToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}
