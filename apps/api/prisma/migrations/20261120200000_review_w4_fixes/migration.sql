-- Wave 4 adversarial review fixes (Stream F6).
-- Additive migration: adds a per-claim nonce (claim_nonce) to webhook_deliveries
-- so a stale worker whose lease expired cannot complete a delivery reclaimed by another worker.

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "claim_nonce" TEXT;
