-- Migration: 20261129190000_add_booking_request_pricing_fields
-- Description: Adds proposal price snapshotting, submission baseline, and justification reason fields to BookingRequest table per F-21
-- DO NOT EXECUTE ON PRODUCTION WITHOUT SUPER ADMIN DOWNTIME WINDOW / AUTHORIZATION

-- 1. AlterTable: Add the three required columns to BookingRequest
ALTER TABLE "BookingRequest" ADD COLUMN IF NOT EXISTS "officialPriceAtSubmission" DECIMAL(14,2);
ALTER TABLE "BookingRequest" ADD COLUMN IF NOT EXISTS "proposedPrice" DECIMAL(14,2);
ALTER TABLE "BookingRequest" ADD COLUMN IF NOT EXISTS "priceChangeReason" TEXT;

-- 2. Backfill existing records:
-- For any existing BookingRequest where proposedPrice is null, populate from the existing "price" column
UPDATE "BookingRequest"
SET "proposedPrice" = "price"
WHERE "proposedPrice" IS NULL;

-- For any existing BookingRequest where officialPriceAtSubmission is null:
-- First attempt backfill from creation AuditEntry if recorded
UPDATE "BookingRequest" br
SET "officialPriceAtSubmission" = (ae."oldValue"->>'officialPriceAtSubmission')::DECIMAL(14,2)
FROM "AuditEntry" ae
WHERE ae."entityType" = 'booking_request'
  AND ae."entityId" = br."id"
  AND ae."action" = 'BOOKING_REQUEST_CREATED'
  AND ae."oldValue"->>'officialPriceAtSubmission' IS NOT NULL
  AND br."officialPriceAtSubmission" IS NULL;

-- If no creation audit entry exists, officialPriceAtSubmission remains NULL.
-- Per audit instruction: Never fallback to Plot.price or fabricate historical baseline pricing.
-- Applications and UI safely handle NULL officialPriceAtSubmission with graceful backward compatibility.

-- Backfill priceChangeReason from AuditEntry if available
UPDATE "BookingRequest" br
SET "priceChangeReason" = ae."newValue"->>'priceChangeReason'
FROM "AuditEntry" ae
WHERE ae."entityType" = 'booking_request'
  AND ae."entityId" = br."id"
  AND ae."action" = 'BOOKING_REQUEST_CREATED'
  AND ae."newValue"->>'priceChangeReason' IS NOT NULL
  AND br."priceChangeReason" IS NULL;
