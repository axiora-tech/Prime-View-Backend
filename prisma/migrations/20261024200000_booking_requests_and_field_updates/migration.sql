-- ==============================================================================
-- Migration: 20261024200000_booking_requests_and_field_updates
-- Description: BookingRequest table, strict RLS policies, nullable & unique CNIC,
--              Booking.paymentReference, Reservation.customerCity, and sub-admin
--              can_view_my_booking_requests permissions backfill.
-- ==============================================================================

-- 1. Create BookingRequest Table
CREATE TABLE IF NOT EXISTS "BookingRequest" (
    "id" TEXT NOT NULL,
    "plotId" TEXT NOT NULL,
    "blockId" TEXT NOT NULL,
    "requestedByAdminId" TEXT NOT NULL,
    "applicantName" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "cnic" TEXT,
    "email" TEXT,
    "paymentReference" TEXT NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "matchedCustomerId" TEXT,
    "sourceReservationId" TEXT,
    "previousPlotStatus" "PlotStatus" NOT NULL DEFAULT 'available',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "rejectionReason" TEXT,
    "decidedByAdminId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "bookingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingRequest_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "BookingRequest_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected', 'cancelled'))
);

-- 2. Foreign Keys
ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_plotId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_plotId_fkey"
  FOREIGN KEY ("plotId") REFERENCES "Plot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_blockId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_blockId_fkey"
  FOREIGN KEY ("blockId") REFERENCES "Block"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_requestedByAdminId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_requestedByAdminId_fkey"
  FOREIGN KEY ("requestedByAdminId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_matchedCustomerId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_matchedCustomerId_fkey"
  FOREIGN KEY ("matchedCustomerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_decidedByAdminId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_decidedByAdminId_fkey"
  FOREIGN KEY ("decidedByAdminId") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_bookingId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_bookingId_fkey"
  FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "BookingRequest" DROP CONSTRAINT IF EXISTS "BookingRequest_sourceReservationId_fkey";
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_sourceReservationId_fkey"
  FOREIGN KEY ("sourceReservationId") REFERENCES "Reservation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 3. Indexes
CREATE UNIQUE INDEX IF NOT EXISTS "BookingRequest_plotId_pending_key" ON "BookingRequest"("plotId") WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS "BookingRequest_plotId_idx" ON "BookingRequest"("plotId");
CREATE INDEX IF NOT EXISTS "BookingRequest_blockId_idx" ON "BookingRequest"("blockId");
CREATE INDEX IF NOT EXISTS "BookingRequest_requestedByAdminId_status_idx" ON "BookingRequest"("requestedByAdminId", "status");
CREATE INDEX IF NOT EXISTS "BookingRequest_status_createdAt_idx" ON "BookingRequest"("status", "createdAt");

-- 4. Enable and force Row Level Security
ALTER TABLE "BookingRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BookingRequest" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS booking_request_select_scope ON "BookingRequest";
CREATE POLICY booking_request_select_scope ON "BookingRequest"
  FOR SELECT
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND current_setting('app.can_view_my_booking_requests', true) = 'true'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
    )
  );

DROP POLICY IF EXISTS booking_request_insert_scope ON "BookingRequest";
CREATE POLICY booking_request_insert_scope ON "BookingRequest"
  FOR INSERT
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND current_setting('app.can_book', true) = 'true'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
    )
  );

DROP POLICY IF EXISTS booking_request_update_scope ON "BookingRequest";
CREATE POLICY booking_request_update_scope ON "BookingRequest"
  FOR UPDATE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
      AND status = 'pending'
    )
  )
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
      AND status = 'cancelled'
    )
  );

DROP POLICY IF EXISTS booking_request_delete_scope ON "BookingRequest";
CREATE POLICY booking_request_delete_scope ON "BookingRequest"
  FOR DELETE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
  );

-- 6. Customer CNIC: optional, digits only, unique
ALTER TABLE "Customer" ALTER COLUMN "cnic" DROP NOT NULL;
UPDATE "Customer" SET "cnic" = NULL WHERE cnic IS NOT NULL AND regexp_replace(cnic, '\D', '', 'g') = '';
UPDATE "Customer" SET "cnic" = regexp_replace(cnic, '\D', '', 'g') WHERE cnic IS NOT NULL AND cnic ~ '\D';
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_cnic_key" UNIQUE ("cnic");

-- 7. Add Booking.paymentReference
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "paymentReference" TEXT;

-- 8. Add Reservation.customerCity
ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "customerCity" TEXT;

-- 9. Backfill Sub-Admin Permissions: Grant can_view_my_booking_requests to all sub-admins with can_book
SELECT set_config('app.current_role', 'super_admin', true);

UPDATE "AdminUser"
SET permissions = jsonb_set(COALESCE(permissions::jsonb, '{}'::jsonb), '{can_view_my_booking_requests}', 'true'::jsonb)
WHERE role = 'sub_admin'
  AND (permissions->>'can_book')::boolean = true;
