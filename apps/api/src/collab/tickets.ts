import { createHash, randomBytes } from 'node:crypto';
import { forgetWork } from './work-budget.ts';

const TICKET_TTL_MS = 30_000;
const BAN_DURATION_MS = 10 * 60 * 1000;
const BAN_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_BAN_ENTRIES = 10_000;

interface TicketEntry {
  userId: string;
  pageId: string;
  // The credential_version of the access token that minted the ticket. The socket route refuses the ticket when the
  // account has moved on (password changed or reset) between minting and connecting.
  credentialVersion: number;
  // The session (refresh-token family) the token was issued for (pen test 2026-11-30 L3). The socket route refuses
  // the ticket when that session was ended (signed out) between minting and connecting. Pre-change tokens have none.
  sessionId?: string;
  expiresAt: number;
}

const ticketStore = new Map<string, TicketEntry>();
const banStore = new Map<string, number>();

function pruneExpiredBans(now = Date.now()): void {
  for (const [key, until] of banStore.entries()) {
    if (until <= now) {
      banStore.delete(key);
    }
  }
}

const banPruneTimer = setInterval(() => {
  pruneExpiredBans();
}, BAN_PRUNE_INTERVAL_MS);
banPruneTimer.unref();

function hashTicket(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function pruneExpiredTickets(now: number): void {
  if (ticketStore.size < 1000) return;
  for (const [hash, entry] of ticketStore.entries()) {
    if (entry.expiresAt <= now) {
      ticketStore.delete(hash);
    }
  }
}

export function createCollabTicket(
  userId: string,
  pageId: string,
  credentialVersion: number,
  sessionId?: string,
): { ticket: string; expiresIn: number } {
  const now = Date.now();
  pruneExpiredTickets(now);
  const raw = randomBytes(32).toString('base64url');
  ticketStore.set(hashTicket(raw), {
    userId,
    pageId,
    credentialVersion,
    sessionId,
    expiresAt: now + TICKET_TTL_MS,
  });
  return { ticket: raw, expiresIn: Math.floor(TICKET_TTL_MS / 1000) };
}

/** Whose ticket this is, for the request limits only: it is neither used up nor checked against a page. */
export function ownerOfCollabTicket(raw: string): { sub: string; cv: number; sid?: string } | null {
  const entry = ticketStore.get(hashTicket(raw));
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return { sub: entry.userId, cv: entry.credentialVersion, sid: entry.sessionId };
}

export function extractTicketFromSubprotocol(header: string | string[] | undefined): string {
  if (!header) return '';
  const raw = Array.isArray(header) ? header.join(',') : header;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.startsWith('ticket.')) {
      return trimmed.slice('ticket.'.length);
    }
  }
  return '';
}

export function consumeCollabTicket(
  raw: string,
  pageId: string,
): { userId: string; credentialVersion: number; sessionId?: string } | null {
  if (!raw || raw.length > 256) return null;
  const hash = hashTicket(raw);
  const entry = ticketStore.get(hash);
  if (!entry) return null;
  // Single-use: delete immediately regardless of validity.
  ticketStore.delete(hash);
  if (entry.expiresAt <= Date.now()) return null;
  if (entry.pageId !== pageId) return null;
  return { userId: entry.userId, credentialVersion: entry.credentialVersion, sessionId: entry.sessionId };
}

function banKey(pageId: string, userId: string): string {
  return `${pageId}:${userId}`;
}

export function banUserFromCollab(pageId: string, userId: string, durationMs = BAN_DURATION_MS): void {
  const now = Date.now();
  const key = banKey(pageId, userId);
  banStore.delete(key);
  if (banStore.size >= MAX_BAN_ENTRIES) {
    pruneExpiredBans(now);
    while (banStore.size >= MAX_BAN_ENTRIES) {
      const oldest = banStore.keys().next().value;
      if (oldest === undefined) break;
      banStore.delete(oldest);
    }
  }
  banStore.set(key, now + durationMs);
}

export function isUserBannedFromCollab(pageId: string, userId: string): boolean {
  const key = banKey(pageId, userId);
  const until = banStore.get(key);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    banStore.delete(key);
    return false;
  }
  return true;
}

/** Refusals (a batch refused for a size limit or the room's parked-content cap, nothing proven against its sender) of one
 *  account on one page within REFUSAL_WINDOW_MS. At REFUSALS_BEFORE_COOLDOWN the account is suspended from the page's
 *  collab session for the window, the same way a ban suspends it but without an audit row (re-review 2026-12-21
 *  #4: a refused sender could otherwise reconnect and force a full strict-plus-relaxed validation again and again).
 *  Deterministic (a count in a fixed window) and bounded (MAX_BAN_ENTRIES keys, at most REFUSALS_BEFORE_COOLDOWN
 *  timestamps each). */
export const REFUSALS_BEFORE_COOLDOWN = 5;
const REFUSAL_WINDOW_MS = 10 * 60 * 1000;
const refusalStore = new Map<string, number[]>();

function recentRefusals(key: string, now: number): number[] {
  return (refusalStore.get(key) ?? []).filter((t) => t > now - REFUSAL_WINDOW_MS);
}

/** Records one refusal; true when it starts a cooldown. */
export function noteCollabRefusal(pageId: string, userId: string): boolean {
  const now = Date.now();
  const key = banKey(pageId, userId);
  const recent = [...recentRefusals(key, now), now].slice(-REFUSALS_BEFORE_COOLDOWN);
  refusalStore.delete(key);
  while (refusalStore.size >= MAX_BAN_ENTRIES) refusalStore.delete(refusalStore.keys().next().value!);
  refusalStore.set(key, recent);
  if (recent.length < REFUSALS_BEFORE_COOLDOWN) return false;
  banUserFromCollab(pageId, userId, REFUSAL_WINDOW_MS);
  return true;
}

export function collabRefusalCountForTest(pageId: string, userId: string): number {
  return recentRefusals(banKey(pageId, userId), Date.now()).length;
}

export function clearCollabTicketState(): void {
  ticketStore.clear();
  banStore.clear();
  refusalStore.clear();
  forgetWork();
}
