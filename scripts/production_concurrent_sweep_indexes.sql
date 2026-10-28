-- Production-safe Non-Blocking Concurrent Index Creation
-- Execute directly in Supabase SQL editor or via psql (never inside a transaction)

-- 1. Partial index on Plot active locks (lockedBy / lockedAt)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_plot_locked_active
ON "Plot" ("lockedBy", "lockedAt")
WHERE "lockedBy" IS NOT NULL;

-- 2. Partial index on Reservation active expiry (validUntil)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reservation_active_expiry
ON "Reservation" ("validUntil")
WHERE "status" = 'active';

-- 3. Partial index on ContentBlock active locks (lockedBy / lockedAt)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_content_block_locked_active
ON "ContentBlock" ("lockedBy", "lockedAt")
WHERE "lockedBy" IS NOT NULL;

-- Rollback SQL:
-- DROP INDEX CONCURRENTLY IF EXISTS idx_plot_locked_active;
-- DROP INDEX CONCURRENTLY IF EXISTS idx_reservation_active_expiry;
-- DROP INDEX CONCURRENTLY IF EXISTS idx_content_block_locked_active;

