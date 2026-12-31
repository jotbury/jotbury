-- Wave 3 adversarial review fixes (Stream F5).
-- Additive migration: adds a lease timestamp column (processing_until) to webhook_deliveries
-- so crashed or stalled workers do not leave deliveries stuck in 'processing' permanently.

ALTER TABLE "webhook_deliveries"
  ADD COLUMN IF NOT EXISTS "processing_until" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "webhook_deliveries_processing_lease_idx"
  ON "webhook_deliveries"("status", "processing_until")
  WHERE "status" = 'processing';
