-- ==============================================================================
-- Migration: 20261111121000_payment_schema_drift_and_indexes
-- Description:
--   1. Reconcile PaymentAllocation.amountApplied (DOUBLE PRECISION -> DECIMAL(14,2))
--   2. Reconcile ReceiptSubmission.paymentKind (backfill NULL -> 'regular', NOT NULL DEFAULT 'regular')
--   3. Confirm PaymentAllocation_receiptId_fkey is ON UPDATE CASCADE ON DELETE RESTRICT
--      to preserve historical financial allocation records
--   4. Create missing query & trigger performance indexes on PaymentRecord,
--      PaymentAllocation, and ReceiptSubmission
--   5. Harden trg_payment_record_financial_guard() to compare cancelledAt against
--      UTC clock_timestamp() regardless of PostgreSQL session TimeZone
-- ==============================================================================

-- 1. PaymentAllocation.amountApplied -> DECIMAL(14, 2)
ALTER TABLE public."PaymentAllocation"
  ALTER COLUMN "amountApplied" TYPE DECIMAL(14, 2)
  USING ROUND("amountApplied"::numeric, 2);

-- 2. ReceiptSubmission.paymentKind -> NOT NULL DEFAULT 'regular'
UPDATE public."ReceiptSubmission"
SET "paymentKind" = 'regular'::public."PaymentKind"
WHERE "paymentKind" IS NULL;

ALTER TABLE public."ReceiptSubmission"
  ALTER COLUMN "paymentKind" SET DEFAULT 'regular'::public."PaymentKind",
  ALTER COLUMN "paymentKind" SET NOT NULL;

-- 3. Preserve financial ledger integrity: ensure PaymentAllocation_receiptId_fkey is RESTRICT
DO $$
DECLARE
  v_confdeltype "char";
BEGIN
  SELECT c.confdeltype
  INTO v_confdeltype
  FROM pg_constraint c
  WHERE c.conname = 'PaymentAllocation_receiptId_fkey'
    AND c.conrelid = 'public."PaymentAllocation"'::regclass;

  IF v_confdeltype IS DISTINCT FROM 'r' THEN
    ALTER TABLE public."PaymentAllocation"
      DROP CONSTRAINT IF EXISTS "PaymentAllocation_receiptId_fkey";
    ALTER TABLE public."PaymentAllocation"
      ADD CONSTRAINT "PaymentAllocation_receiptId_fkey"
      FOREIGN KEY ("receiptId") REFERENCES public."ReceiptSubmission"(id)
      ON UPDATE CASCADE ON DELETE RESTRICT;
  END IF;
END $$;

-- 4. Missing Payment & Receipt indexes
CREATE INDEX IF NOT EXISTS "PaymentRecord_bookingId_status_dueDate_idx"
  ON public."PaymentRecord"("bookingId", "status", "dueDate");

CREATE INDEX IF NOT EXISTS "PaymentRecord_status_dueDate_idx"
  ON public."PaymentRecord"("status", "dueDate");

CREATE INDEX IF NOT EXISTS "PaymentAllocation_receiptId_idx"
  ON public."PaymentAllocation"("receiptId");

CREATE INDEX IF NOT EXISTS "PaymentAllocation_paymentRecordId_idx"
  ON public."PaymentAllocation"("paymentRecordId");

CREATE INDEX IF NOT EXISTS "ReceiptSubmission_bookingId_idx"
  ON public."ReceiptSubmission"("bookingId");

CREATE INDEX IF NOT EXISTS "ReceiptSubmission_paymentRecordId_idx"
  ON public."ReceiptSubmission"("paymentRecordId");

-- 5. Normalize cancelledAt check in trg_payment_record_financial_guard() to UTC clock_timestamp()
--    so TIMESTAMP WITHOUT TIME ZONE comparisons succeed identically in any PG session TimeZone.
CREATE OR REPLACE FUNCTION trg_payment_record_financial_guard()
RETURNS trigger AS $$
DECLARE
  v_delta NUMERIC;
  v_matching_receipt RECORD;
BEGIN
  -- Rule 1: Prevent altering the scheduled installment obligation amount once payments have been collected
  IF OLD."paidAmount" > 0 AND NEW."amount" IS DISTINCT FROM OLD."amount" THEN
    RAISE EXCEPTION 'Financial Invariant: Cannot alter installment amount (%) on PaymentRecord ID % because PKR % has already been collected.', OLD."amount", OLD.id, OLD."paidAmount"
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Rule 2: Reversal Protection (supports regular single-bill & multi-installment balloon receipts)
  -- NO CUSTOM GUC IS TRUSTED!
  IF (NEW."paidAmount" < OLD."paidAmount") OR (OLD."status" = 'paid' AND NEW."status" <> 'paid') THEN
    v_delta := OLD."paidAmount" - NEW."paidAmount";

    -- Attempt 1: Regular single-bill receipt
    SELECT r.id, r."amount", r."customerId", r."bookingId", r."paymentRecordId", r."cancelledAt"
    INTO v_matching_receipt
    FROM public."ReceiptSubmission" r
    WHERE r."paymentRecordId" = OLD.id
      AND r."bookingId" = OLD."bookingId"
      AND r."status" = 'cancelled'
      AND r."amount" = v_delta
      AND r."cancelledAt" IS NOT NULL
      AND r."cancelledAt" >= ((clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '60 seconds')
    ORDER BY r."cancelledAt" DESC
    LIMIT 1;

    -- Attempt 2: Multi-installment Balloon receipt via PaymentAllocation
    IF v_matching_receipt.id IS NULL THEN
      SELECT r.id, r."amount", r."customerId", r."bookingId", r."paymentRecordId", r."cancelledAt"
      INTO v_matching_receipt
      FROM public."ReceiptSubmission" r
      JOIN public."PaymentAllocation" a ON a."receiptId" = r.id
      WHERE a."paymentRecordId" = OLD.id
        AND a."amountApplied" = v_delta
        AND r."bookingId" = OLD."bookingId"
        AND r."status" = 'cancelled'
        AND r."cancelledAt" IS NOT NULL
        AND r."cancelledAt" >= ((clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '60 seconds')
      ORDER BY r."cancelledAt" DESC
      LIMIT 1;
    END IF;

    IF v_matching_receipt.id IS NULL THEN
      RAISE EXCEPTION 'Financial History Protection: Unauthorized reduction of paidAmount on PaymentRecord ID %. Reversal requires an exact matching ReceiptSubmission record where paymentRecordId = %, bookingId = %, status = "cancelled", and amount = % (attempted reduction: %).',
        OLD.id, OLD.id, OLD."bookingId", v_delta, v_delta
        USING ERRCODE = 'restrict_violation';
    END IF;

    -- Enforce Single-Use Consumption
    IF EXISTS (
      SELECT 1 FROM public."_consumed_payment_reversals"
      WHERE "receipt_id" = v_matching_receipt.id AND "payment_record_id" = OLD.id
    ) THEN
      RAISE EXCEPTION 'Financial History Protection: Cancelled receipt % has already authorized reversal on PaymentRecord ID % and cannot be reused.', v_matching_receipt.id, OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    INSERT INTO public."_consumed_payment_reversals" ("receipt_id", "payment_record_id", "reversed_amount", "consumed_at")
    VALUES (v_matching_receipt.id, OLD.id, v_delta, clock_timestamp());
  END IF;

  -- Rule 3: Basic range checks
  IF NEW."paidAmount" < 0 THEN
    RAISE EXCEPTION 'Paid amount cannot be negative.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."paidAmount" > NEW."amount" THEN
    RAISE EXCEPTION 'Paid amount (%) cannot exceed scheduled installment amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

  -- Rule 4: State-to-Amount Invariants
  IF NEW."status" = 'paid' AND NEW."paidAmount" <> NEW."amount" THEN
    RAISE EXCEPTION 'Financial Invariant: Status "paid" requires paidAmount (%) to equal installment amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."status" IN ('pending', 'overdue') AND NEW."paidAmount" > 0 THEN
    RAISE EXCEPTION 'Financial Invariant: Status "%" requires paidAmount to be 0. Found %.', NEW."status", NEW."paidAmount"
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."status" = 'partially_paid' AND (NEW."paidAmount" <= 0 OR NEW."paidAmount" >= NEW."amount") THEN
    RAISE EXCEPTION 'Financial Invariant: Status "partially_paid" requires 0 < paidAmount (%) < amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

