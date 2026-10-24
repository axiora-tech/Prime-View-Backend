-- CreateTable
CREATE TABLE "BookingRequest" (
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

    CONSTRAINT "BookingRequest_pkey" PRIMARY KEY ("id")
);

-- Foreign Keys
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_plotId_fkey" FOREIGN KEY ("plotId") REFERENCES "Plot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_requestedByAdminId_fkey" FOREIGN KEY ("requestedByAdminId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_matchedCustomerId_fkey" FOREIGN KEY ("matchedCustomerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BookingRequest" ADD CONSTRAINT "BookingRequest_decidedByAdminId_fkey" FOREIGN KEY ("decidedByAdminId") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Indexes
CREATE UNIQUE INDEX "BookingRequest_plotId_pending_key" ON "BookingRequest"("plotId") WHERE status = 'pending';
CREATE INDEX "BookingRequest_plotId_idx" ON "BookingRequest"("plotId");
CREATE INDEX "BookingRequest_requestedByAdminId_status_idx" ON "BookingRequest"("requestedByAdminId", "status");
CREATE INDEX "BookingRequest_status_createdAt_idx" ON "BookingRequest"("status", "createdAt");

-- Enable and force Row Level Security
ALTER TABLE "BookingRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BookingRequest" FORCE ROW LEVEL SECURITY;

-- Policies for BookingRequest
DROP POLICY IF EXISTS booking_request_select_scope ON "BookingRequest";
CREATE POLICY booking_request_select_scope ON "BookingRequest"
  FOR SELECT
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR "requestedByAdminId" = current_setting('app.current_admin_id', true)
    OR current_setting('app.current_role', true) = ''
  );

DROP POLICY IF EXISTS booking_request_insert_scope ON "BookingRequest";
CREATE POLICY booking_request_insert_scope ON "BookingRequest"
  FOR INSERT
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
      AND current_setting('app.can_book', true) = 'true'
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
  );

-- 2. Alter Customer cnic to nullable, and create partial unique index
ALTER TABLE "Customer" ALTER COLUMN "cnic" DROP NOT NULL;
DROP INDEX IF EXISTS "Customer_cnic_unique_idx";
CREATE UNIQUE INDEX "Customer_cnic_unique_idx" ON "Customer"("cnic") WHERE "cnic" IS NOT NULL;

-- 3. Add Booking.paymentReference
ALTER TABLE "Booking" ADD COLUMN IF NOT EXISTS "paymentReference" TEXT;

-- 4. Add Reservation.customerCity
ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "customerCity" TEXT;
