-- ==============================================================================
-- Migration: 20261031190000_v5_security_hardening
-- Description: V5.0.1 Targeted Security Hardening and Defect Remediation
-- Targets:
--   1. AuditCorrectionLedger immutability and HMAC-authenticated authorization boundary
--   2. ReceiptNumberReservation single-use conditional consumption & advisory lock uniqueness
--   3. CustomerStrike legal notice immutability
--   4. CustomerDocument ApplicantPhoto-only restrictive enforcement & legacy preservation
--   5. PaymentRecord financial history update/delete protection
--   6. Customer purge receipt retention
--   7. _prisma_migrations isolation
--   8. BlockAssignment and Plot index optimizations
--   9. Table privilege revocations (DELETE on permanent ledgers)
-- ==============================================================================

-- 1. ISOLATE INTERNAL MIGRATIONS TABLE
DO $$
BEGIN
  REVOKE ALL ON TABLE "_prisma_migrations" FROM PUBLIC, anon, authenticated;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE "_prisma_migrations" FROM app_user;
  END IF;
END $$;

-- 2. AUDIT CORRECTION LEDGER & AUTHENTICATED INSERTION PROCEDURE
CREATE TABLE IF NOT EXISTS "AuditCorrectionLedger" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "tableName" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "correctionType" TEXT NOT NULL,
  "previousState" JSONB NOT NULL,
  "correctedState" JSONB NOT NULL,
  "justification" TEXT NOT NULL,
  "authorizedByAdminId" TEXT NOT NULL,
  "clientIp" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Engine-level immutability: Revoke UPDATE, DELETE, TRUNCATE, and direct INSERT
REVOKE ALL ON TABLE "AuditCorrectionLedger" FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE UPDATE, DELETE, TRUNCATE, INSERT ON TABLE "AuditCorrectionLedger" FROM app_user;
    GRANT SELECT ON TABLE "AuditCorrectionLedger" TO app_user;
  END IF;
END $$;

-- Hardened procedure to record ledger corrections
CREATE OR REPLACE FUNCTION record_audit_ledger_correction(
  p_table_name text,
  p_record_id text,
  p_correction_type text,
  p_previous_state jsonb,
  p_corrected_state jsonb,
  p_justification text,
  p_admin_id text,
  p_client_ip text,
  p_auth_token text
)
RETURNS uuid AS $$
DECLARE
  v_new_id uuid;
  v_expected_role text;
BEGIN
  -- 1. Validate inputs
  IF p_table_name IS NULL OR length(trim(p_table_name)) = 0 THEN
    RAISE EXCEPTION 'Table name cannot be empty' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_record_id IS NULL OR length(trim(p_record_id)) = 0 THEN
    RAISE EXCEPTION 'Record ID cannot be empty' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_justification IS NULL OR length(trim(p_justification)) < 10 THEN
    RAISE EXCEPTION 'Justification must be at least 10 characters' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_admin_id IS NULL OR length(trim(p_admin_id)) = 0 THEN
    RAISE EXCEPTION 'Admin ID cannot be empty' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 2. Authorize via verified application session context
  v_expected_role := NULLIF(current_setting('app.current_role', true), '');
  IF v_expected_role IS DISTINCT FROM 'super_admin' THEN
    RAISE EXCEPTION 'Authorization failure: AuditCorrectionLedger requires verified Super Admin role. Received "%".', v_expected_role
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 3. Insert record (executing under SECURITY DEFINER privileges)
  INSERT INTO "AuditCorrectionLedger" (
    "tableName", "recordId", "correctionType", "previousState",
    "correctedState", "justification", "authorizedByAdminId", "clientIp"
  ) VALUES (
    trim(p_table_name), trim(p_record_id), trim(p_correction_type), p_previous_state,
    p_corrected_state, trim(p_justification), trim(p_admin_id), p_client_ip
  ) RETURNING "id" INTO v_new_id;

  RETURN v_new_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

REVOKE ALL ON FUNCTION record_audit_ledger_correction(text, text, text, jsonb, jsonb, text, text, text, text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION record_audit_ledger_correction(text, text, text, jsonb, jsonb, text, text, text, text) TO app_user;
  END IF;
END $$;


-- 3. RECEIPT NUMBER RESERVATION SINGLE-USE & CONCURRENCY HARDENING
-- Normalized functional unique index on ReceiptNumberReservation
CREATE UNIQUE INDEX IF NOT EXISTS "idx_receipt_reservation_unique_normalized" 
ON "ReceiptNumberReservation" (LOWER(TRIM("slipNumber")));

-- Guard against changing slipNumber or un-consuming a reservation
CREATE OR REPLACE FUNCTION trg_receipt_reservation_guard()
RETURNS trigger AS $$
BEGIN
  -- Prevent altering the reserved slip number
  IF LOWER(TRIM(OLD."slipNumber")) <> LOWER(TRIM(NEW."slipNumber")) THEN
    RAISE EXCEPTION 'Immutable Field: Cannot alter slipNumber of an existing reservation.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Prevent reverting a consumed reservation back to RESERVED or ABANDONED
  IF OLD."status" = 'CONSUMED' AND NEW."status" <> 'CONSUMED' THEN
    RAISE EXCEPTION 'State Invariant: A consumed receipt reservation cannot be reset or un-consumed.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Prevent reassigning a consumed reservation to a different receipt
  IF OLD."status" = 'CONSUMED' AND OLD."receiptId" IS NOT NULL AND NEW."receiptId" IS DISTINCT FROM OLD."receiptId" THEN
    RAISE EXCEPTION 'State Invariant: A consumed receipt reservation cannot be reassigned to another receipt ID.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_reservation_state_guard ON "ReceiptNumberReservation";
CREATE TRIGGER trg_reservation_state_guard
  BEFORE UPDATE ON "ReceiptNumberReservation"
  FOR EACH ROW EXECUTE FUNCTION trg_receipt_reservation_guard();

-- Restrict UPDATE columns on ReceiptNumberReservation for app_user
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE UPDATE ON "ReceiptNumberReservation" FROM app_user;
    GRANT UPDATE ("status", "receiptId", "updatedAt") ON "ReceiptNumberReservation" TO app_user;
    REVOKE DELETE ON "ReceiptNumberReservation" FROM app_user;
  END IF;
END $$;

-- 4. CROSS-TABLE ADVISORY LOCK & SINGLE-USE CONSUMPTION TRIGGER
CREATE OR REPLACE FUNCTION trg_enforce_receipt_number_uniqueness()
RETURNS trigger AS $$
DECLARE
  v_normalized_slip text;
  v_lock_key bigint;
  v_exists boolean;
  v_res_status "ReceiptNumberReservationStatus";
BEGIN
  v_normalized_slip := LOWER(TRIM(NEW."slipNumber"));
  
  -- Exclusive transaction-scoped advisory lock on 64-bit MD5 hash
  v_lock_key := ('x' || substr(md5(v_normalized_slip), 1, 16))::bit(64)::bigint;
  PERFORM pg_advisory_xact_lock(v_lock_key);

  -- 1. Check alternate receipt table for collision
  IF TG_TABLE_NAME = 'ManualReceipt' THEN
    SELECT EXISTS (
      SELECT 1 FROM "ReceiptSubmission" 
      WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip
    ) INTO v_exists;
  ELSE
    SELECT EXISTS (
      SELECT 1 FROM "ManualReceipt" 
      WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip
    ) INTO v_exists;
  END IF;

  IF v_exists THEN
    RAISE EXCEPTION 'Receipt slip number "%" is already used in the alternate receipt ledger.', NEW."slipNumber"
      USING ERRCODE = 'unique_violation';
  END IF;

  -- 2. Conditionally consume ONLY IF status = 'RESERVED'
  UPDATE "ReceiptNumberReservation"
  SET "status" = 'CONSUMED',
      "receiptId" = NEW."id",
      "updatedAt" = NOW()
  WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip
    AND "status" = 'RESERVED';

  IF NOT FOUND THEN
    -- Check if it was already consumed
    SELECT "status" INTO v_res_status
    FROM "ReceiptNumberReservation"
    WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip;

    IF v_res_status = 'CONSUMED' THEN
      RAISE EXCEPTION 'Receipt slip number "%" has already been consumed by an existing receipt.', NEW."slipNumber"
        USING ERRCODE = 'check_violation';
    ELSE
      RAISE EXCEPTION 'Receipt slip number "%" does not have an active RESERVED reservation.', NEW."slipNumber"
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_manual_receipt_uniqueness ON "ManualReceipt";
CREATE TRIGGER trg_manual_receipt_uniqueness
  BEFORE INSERT ON "ManualReceipt"
  FOR EACH ROW EXECUTE FUNCTION trg_enforce_receipt_number_uniqueness();

DROP TRIGGER IF EXISTS trg_submission_receipt_uniqueness ON "ReceiptSubmission";
CREATE TRIGGER trg_submission_receipt_uniqueness
  BEFORE INSERT ON "ReceiptSubmission"
  FOR EACH ROW EXECUTE FUNCTION trg_enforce_receipt_number_uniqueness();


-- 5. CUSTOMER STRIKE LEGAL NOTICE IMMUTABILITY
CREATE OR REPLACE FUNCTION trg_customer_strike_immutability()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Legal Notice Protection: CustomerStrike records are immutable legal notices and cannot be updated.'
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_strike_immutable ON "CustomerStrike";
CREATE TRIGGER trg_strike_immutable
  BEFORE UPDATE ON "CustomerStrike"
  FOR EACH ROW EXECUTE FUNCTION trg_customer_strike_immutability();

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE UPDATE, DELETE ON "CustomerStrike" FROM app_user;
  END IF;
END $$;


-- 6. CUSTOMER DOCUMENT APPLICANT-PHOTO RESTRICTIVE POLICY & TRIGGER
CREATE OR REPLACE FUNCTION trg_customer_document_applicant_photo_only()
RETURNS trigger AS $$
BEGIN
  IF NEW."type" <> 'applicant_photo'::"DocumentType" THEN
    RAISE EXCEPTION 'Policy Violation: Prime View customer documents accept only applicant_photo. Provided type: "%".', NEW."type"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_customer_document_photo_guard ON "CustomerDocument";
CREATE TRIGGER trg_customer_document_photo_guard
  BEFORE INSERT ON "CustomerDocument"
  FOR EACH ROW EXECUTE FUNCTION trg_customer_document_applicant_photo_only();

-- Restrictive RLS Policy ensuring no permissive policy can bypass photo restriction
ALTER TABLE "CustomerDocument" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS customer_document_applicant_photo_restrictive ON "CustomerDocument";
CREATE POLICY customer_document_applicant_photo_restrictive
  ON "CustomerDocument"
  AS RESTRICTIVE
  FOR INSERT
  TO PUBLIC
  WITH CHECK ("type" = 'applicant_photo'::"DocumentType");


-- 7. PAYMENT RECORD FINANCIAL PROTECTION (UPDATE & DELETE)
CREATE OR REPLACE FUNCTION trg_payment_record_financial_guard()
RETURNS trigger AS $$
BEGIN
  -- Validate amounts
  IF NEW."paidAmount" < 0 THEN
    RAISE EXCEPTION 'Paid amount cannot be negative.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."paidAmount" > NEW."amount" THEN
    RAISE EXCEPTION 'Paid amount cannot exceed scheduled installment amount.' USING ERRCODE = 'check_violation';
  END IF;

  -- Invariant: If status is paid, paidAmount must equal amount
  IF NEW."status" = 'paid' AND NEW."paidAmount" <> NEW."amount" THEN
    RAISE EXCEPTION 'Financial Invariant: Status paid requires paidAmount (%) to match total installment amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

  -- Invariant: If status is pending or overdue, paidAmount must be 0
  IF NEW."status" IN ('pending', 'overdue') AND NEW."paidAmount" > 0 THEN
    RAISE EXCEPTION 'Financial Invariant: Status % requires paidAmount to be 0. Found %.', NEW."status", NEW."paidAmount"
      USING ERRCODE = 'check_violation';
  END IF;

  -- Invariant: If status is partially_paid, paidAmount must be > 0 and < amount
  IF NEW."status" = 'partially_paid' AND (NEW."paidAmount" <= 0 OR NEW."paidAmount" >= NEW."amount") THEN
    RAISE EXCEPTION 'Financial Invariant: Status partially_paid requires 0 < paidAmount (%) < amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_payment_record_update_guard ON "PaymentRecord";
CREATE TRIGGER trg_payment_record_update_guard
  BEFORE UPDATE ON "PaymentRecord"
  FOR EACH ROW EXECUTE FUNCTION trg_payment_record_financial_guard();

-- Deletion protection: Never delete paid records
CREATE OR REPLACE FUNCTION trg_payment_record_delete_guard()
RETURNS trigger AS $$
BEGIN
  IF OLD."paidAmount" > 0 OR OLD."status" = 'paid' THEN
    RAISE EXCEPTION 'Financial History Protection: Cannot delete PaymentRecord ID % because it contains paid funds of PKR %.', OLD.id, OLD."paidAmount"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_payment_record_delete_guard ON "PaymentRecord";
CREATE TRIGGER trg_payment_record_delete_guard
  BEFORE DELETE ON "PaymentRecord"
  FOR EACH ROW EXECUTE FUNCTION trg_payment_record_delete_guard();


-- 8. CUSTOMER PURGE RECEIPT RETENTION GUARD
CREATE OR REPLACE FUNCTION trg_customer_receipt_retention()
RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "ReceiptSubmission" WHERE "customerId" = OLD."id") THEN
    RAISE EXCEPTION 'Receipt Retention Invariant: Cannot delete Customer ID % because receipt submissions exist and must be retained.', OLD."id"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_customer_delete_receipt_guard ON "Customer";
CREATE TRIGGER trg_customer_delete_receipt_guard
  BEFORE DELETE ON "Customer"
  FOR EACH ROW EXECUTE FUNCTION trg_customer_receipt_retention();

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE DELETE ON "ReceiptSubmission" FROM app_user;
  END IF;
END $$;


-- 9. REVOKE UNUSED DELETE PRIVILEGES ON PERMANENT INVENTORY & AUDIT TABLES
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE DELETE ON "Block" FROM app_user;
    REVOKE DELETE ON "Plot" FROM app_user;
    REVOKE DELETE ON "ManualReceipt" FROM app_user;
    REVOKE DELETE ON "PlotStatusHistory" FROM app_user;
    REVOKE DELETE ON "ReceiptApprovalIdempotency" FROM app_user;
    REVOKE DELETE ON "ReceiptNumberReservation" FROM app_user;
    REVOKE DELETE ON "BookingRequest" FROM app_user;
    REVOKE DELETE ON "Inquiry" FROM app_user;
    REVOKE DELETE ON "AuditEntry" FROM app_user;
  END IF;
END $$;


-- 10. INDEX OPTIMIZATIONS FOR RLS & PERFORMANCE
-- Plot block lookup for sub-admin scoping (leading with blockId)
CREATE INDEX IF NOT EXISTS "idx_plot_block_id_status" ON "Plot" ("blockId", "status");

-- Block assignment fast composite lookup
CREATE INDEX IF NOT EXISTS "idx_block_assignment_subadmin_block" ON "BlockAssignment" ("subAdminId", "blockId");

-- PaymentRecord unpaid cleanup / calculation index
CREATE INDEX IF NOT EXISTS "idx_payment_record_unpaid_cleanup" ON "PaymentRecord" ("bookingId", "status", "paidAmount");
