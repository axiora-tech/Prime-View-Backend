-- CreateIndex
-- Phase Two (F-22): Atomic Plot Concurrency and Single-Approval Enforcement
-- Partial unique index ensuring at most one active booking per plot in PostgreSQL storage engine.
-- Active bookings are defined as any booking with status NOT IN ('cancelled', 'void', 'rejected').
--
-- PREREQUISITE NOTICE:
-- DO NOT execute this migration against production until Society Management completes
-- the read-only audit and data reconciliation of the 6 test records on Plot 105 (71aa0849-03fe-48b7-811c-a0f0529f7a75).
-- Attempting to apply this index while multiple active bookings exist for Plot 105 will fail
-- with: ERROR: could not create unique index "unique_active_booking_per_plot" (Key (plotId)=(...) is duplicated).

CREATE UNIQUE INDEX IF NOT EXISTS "unique_active_booking_per_plot"
ON "Booking" ("plotId")
WHERE status NOT IN ('cancelled', 'void', 'rejected');
