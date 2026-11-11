-- Rollback for 20261111121000_payment_schema_drift_and_indexes

-- 1. Drop added indexes
DROP INDEX IF EXISTS public."ReceiptSubmission_paymentRecordId_idx";
DROP INDEX IF EXISTS public."ReceiptSubmission_bookingId_idx";
DROP INDEX IF EXISTS public."PaymentAllocation_paymentRecordId_idx";
DROP INDEX IF EXISTS public."PaymentAllocation_receiptId_idx";
DROP INDEX IF EXISTS public."PaymentRecord_status_dueDate_idx";
DROP INDEX IF EXISTS public."PaymentRecord_bookingId_status_dueDate_idx";

-- 2. Revert ReceiptSubmission.paymentKind NOT NULL constraint
ALTER TABLE public."ReceiptSubmission"
  ALTER COLUMN "paymentKind" DROP NOT NULL;

-- 3. Revert PaymentAllocation.amountApplied to DOUBLE PRECISION
ALTER TABLE public."PaymentAllocation"
  ALTER COLUMN "amountApplied" TYPE DOUBLE PRECISION
  USING "amountApplied"::double precision;

-- 4. Restore prior trg_payment_record_financial_guard() definition
CREATE OR REPLACE FUNCTION trg_payment_record_financial_guard()
RETURNS trigger AS $$
DECLARE
  v_delta NUMERIC;
  v_matching_receipt RECORD;
BEGIN
  IF OLD."paidAmount" > 0 AND NEW."amount" IS DISTINCT FROM OLD."amount" THEN
    RAISE EXCEPTION 'Financial Invariant: Cannot alter installment amount (%) on PaymentRecord ID % because PKR % has already been collected.', OLD."amount", OLD.id, OLD."paidAmount"
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF (NEW."paidAmount" < OLD."paidAmount") OR (OLD."status" = 'paid' AND NEW."status" <> 'paid') THEN
    v_delta := OLD."paidAmount" - NEW."paidAmount";

    SELECT r.id, r."amount", r."customerId", r."bookingId", r."paymentRecordId", r."cancelledAt"
    INTO v_matching_receipt
    FROM public."ReceiptSubmission" r
    WHERE r."paymentRecordId" = OLD.id
      AND r."bookingId" = OLD."bookingId"
      AND r."status" = 'cancelled'
      AND r."amount" = v_delta
      AND r."cancelledAt" IS NOT NULL
      AND r."cancelledAt" >= (clock_timestamp() - INTERVAL '60 seconds')
    ORDER BY r."cancelledAt" DESC
    LIMIT 1;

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
        AND r."cancelledAt" >= (clock_timestamp() - INTERVAL '60 seconds')
      ORDER BY r."cancelledAt" DESC
      LIMIT 1;
    END IF;

    IF v_matching_receipt.id IS NULL THEN
      RAISE EXCEPTION 'Financial History Protection: Unauthorized reduction of paidAmount on PaymentRecord ID %. Reversal requires an exact matching ReceiptSubmission record where paymentRecordId = %, bookingId = %, status = "cancelled", and amount = % (attempted reduction: %).',
        OLD.id, OLD.id, OLD."bookingId", v_delta, v_delta
        USING ERRCODE = 'restrict_violation';
    END IF;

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

  IF NEW."paidAmount" < 0 THEN
    RAISE EXCEPTION 'Paid amount cannot be negative.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."paidAmount" > NEW."amount" THEN
    RAISE EXCEPTION 'Paid amount (%) cannot exceed scheduled installment amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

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

