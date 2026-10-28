-- Production-safe Non-Blocking Concurrent Index Creation
-- Execute directly in Supabase SQL editor or via psql (never inside a transaction)

-- 1. Partial index on Plot active locks (eliminates full table scans on Plot table)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_plot_locked_active
ON "Plot" ("lockedAt")
WHERE "lockedBy" IS NOT NULL;

-- 2. Partial index on Reservation active expiry (eliminates full table scans on Reservation table)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_reservation_active_expiry
ON "Reservation" ("validUntil")
WHERE "status" = 'active';

-- Rollback SQL:
-- DROP INDEX CONCURRENTLY IF EXISTS idx_plot_locked_active;
-- DROP INDEX CONCURRENTLY IF EXISTS idx_reservation_active_expiry;
