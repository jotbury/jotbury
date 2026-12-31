-- Expand-only: a per-session id on refresh tokens (pen test 2026-11-30, L3). A SESSION is one refresh-token
-- family: login, register, invite accept and password change each start a new session (a fresh id), and a
-- rotation (refresh) carries the id to the new row. The auth service revokes EVERY live row of a session on
-- logout, the auth middleware refuses an access token whose session has no live row left, and the collab
-- routes refuse tickets and sockets of a dead session — so signing out ends the 15-minute access token,
-- ticket minting and open sockets at once, not only the one presented refresh token.
-- Nullable with no default: rows issued before this change have none and keep today's behaviour (their access
-- tokens expire within 15 minutes). Rollback: revert the code and leave the column in place (nothing else reads
-- it); to drop: ALTER TABLE "refresh_tokens" DROP COLUMN "session_id";
ALTER TABLE "refresh_tokens" ADD COLUMN "session_id" UUID;
