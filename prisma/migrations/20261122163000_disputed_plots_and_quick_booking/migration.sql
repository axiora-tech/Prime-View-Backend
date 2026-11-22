-- ------------------------------------------------------------------------------
-- MIGRATION: 20261122163000_disputed_plots_and_quick_booking
-- DESCRIPTION: Add preDisputeStatus, disputeCustomerId to Plot, payment fields to Booking and BookingRequest, and unique pending constraint
-- ------------------------------------------------------------------------------

-- 1. Add dispute tracking columns to Plot
ALTER TABLE public."Plot"
  ADD COLUMN IF NOT EXISTS "preDisputeStatus" public."PlotStatus",
  ADD COLUMN IF NOT EXISTS "disputeCustomerId" TEXT;

-- 2. Add payment details columns to Booking
ALTER TABLE public."Booking"
  ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "initialPaymentType" TEXT,
  ADD COLUMN IF NOT EXISTS "receiptFileUrl" TEXT;

-- 3. Add payment details columns to BookingRequest and ensure paymentReference is optional
ALTER TABLE public."BookingRequest"
  ADD COLUMN IF NOT EXISTS "paymentMethod" TEXT,
  ADD COLUMN IF NOT EXISTS "initialPaymentType" TEXT,
  ADD COLUMN IF NOT EXISTS "receiptFileUrl" TEXT;

ALTER TABLE public."BookingRequest"
  ALTER COLUMN "paymentReference" DROP NOT NULL;

-- 4. Unique partial index to prevent concurrent duplicate pending booking requests for the same plot
CREATE UNIQUE INDEX IF NOT EXISTS "idx_booking_request_pending_unique"
  ON public."BookingRequest" ("plotId") WHERE "status" = 'pending';

-- 5. Index for disputeCustomerId on Plot
CREATE INDEX IF NOT EXISTS "idx_plot_dispute_customer_id"
  ON public."Plot" ("disputeCustomerId");
