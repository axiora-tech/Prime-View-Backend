-- Create partial index on Plot(lockedBy, lockedAt) WHERE lockedBy IS NOT NULL
CREATE INDEX IF NOT EXISTS "idx_plot_locked_active" ON "Plot" ("lockedBy", "lockedAt") WHERE "lockedBy" IS NOT NULL;

-- Create partial index on Reservation(validUntil) WHERE status = 'active'
CREATE INDEX IF NOT EXISTS "idx_reservation_active_expiry" ON "Reservation" ("validUntil") WHERE "status" = 'active';

-- Create partial index on ContentBlock(lockedBy, lockedAt) WHERE lockedBy IS NOT NULL
CREATE INDEX IF NOT EXISTS "idx_content_block_locked_active" ON "ContentBlock" ("lockedBy", "lockedAt") WHERE "lockedBy" IS NOT NULL;
