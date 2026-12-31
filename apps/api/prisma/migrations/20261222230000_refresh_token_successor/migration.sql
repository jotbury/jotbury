-- Expand-only: which token a renewal gave out for this one, so that the same renewal can be accepted once more when its
-- answer got lost on the way (apps/api/src/auth/service.ts, refresh). It is the id of a row, never a token. Empty again
-- as soon as the renewal was repeated, and empty in every row that a server without this column has spent: for those a
-- second use is a theft at once, as before.
-- No default and no index (it is read from the row that was looked up by its hash), so the table is not rewritten. Gives
-- up after 5 seconds instead of holding up sign-ins behind a long transaction (then: prisma migrate resolve --rolled-back
-- 20261222230000_refresh_token_successor, and deploy again).
-- Rollback: revert the code, end the sign-ins that have two answers with the statement in the release notes
-- ("How to go back"), and leave the column (nothing else reads it); to drop it:
-- ALTER TABLE "refresh_tokens" DROP COLUMN "successor_id";
SET LOCAL lock_timeout = '5s';
ALTER TABLE "refresh_tokens" ADD COLUMN "successor_id" TEXT;
