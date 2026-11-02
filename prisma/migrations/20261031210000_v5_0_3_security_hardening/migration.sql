-- ==============================================================================
-- Migration: 20261031210000_v5_0_3_security_hardening
-- Description: Prime View Master Security Hardening & Cryptographic Invariants
-- Scope:
--   1. Isolate _prisma_migrations and _audit_security_vault
--   2. Cryptographic Secret Vault, Canonical Double-Hash HMAC, Constant-Time XOR & Replay Prevention
--   3. F-06: PaymentRecord Financial Guard with Exact Receipt Association & Single-Use Reversal Tracking
--   4. F-04: CustomerDocument RLS (Permissive Staff + Restrictive Photo Only) & Trigger Defense
--   5. F-02/F-05: ReceiptNumberReservation Terminal State Machine, Advisory Lock & Unique Index
--   6. F-03 & F-07: CustomerStrike Immutability & Customer Deletion Retention
--   7. Least Privilege: Revoke Unnecessary Grants on Audit & Financial Tables
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------------------------
-- 1. ISOLATE INTERNAL MIGRATIONS TABLE
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  REVOKE ALL ON TABLE "_prisma_migrations" FROM PUBLIC, anon, authenticated;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE "_prisma_migrations" FROM app_user;
  END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 2. AUDIT SECURITY VAULT, CANONICAL HMAC & CONSTANT-TIME SIGNATURE COMPARISON
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."_audit_security_vault" (
  "key_name" TEXT PRIMARY KEY,
  "secret_value" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Replay Prevention Table for Consumed Signatures
CREATE TABLE IF NOT EXISTS public."_used_audit_signatures" (
  "signature_hash" TEXT PRIMARY KEY,
  "used_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Strict Access Control on Vault & Replay Tables
REVOKE ALL ON TABLE public."_audit_security_vault" FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public."_used_audit_signatures" FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE public."_audit_security_vault" FROM app_user;
    REVOKE ALL ON TABLE public."_used_audit_signatures" FROM app_user;
  END IF;
END $$;

-- Dedicated Superuser-Only Procedure to Provision/Rotate Vault Secrets
CREATE OR REPLACE PROCEDURE public.set_audit_vault_secret(
  p_key_name TEXT,
  p_secret_value TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_secret_value IS NULL OR length(trim(p_secret_value)) < 32 THEN
    RAISE EXCEPTION 'Audit vault secret must be at least 32 characters in length.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO public."_audit_security_vault" ("key_name", "secret_value", "created_at")
  VALUES (trim(p_key_name), trim(p_secret_value), clock_timestamp())
  ON CONFLICT ("key_name")
  DO UPDATE SET "secret_value" = EXCLUDED."secret_value", "created_at" = clock_timestamp();
END;
$$;

REVOKE ALL ON PROCEDURE public.set_audit_vault_secret(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON PROCEDURE public.set_audit_vault_secret(TEXT, TEXT) FROM app_user;
  END IF;
END $$;

-- Bitwise XOR Constant-Time String Comparison (Eliminates Side-Channel Timing Oracles)
CREATE OR REPLACE FUNCTION timing_safe_compare(a text, b text)
RETURNS boolean AS $$
DECLARE
  v_diff int := 0;
  v_len int;
  i int;
BEGIN
  IF a IS NULL OR b IS NULL THEN
    RETURN false;
  END IF;
  IF length(a) <> length(b) THEN
    RETURN false;
  END IF;
  v_len := length(a);
  FOR i IN 1..v_len LOOP
    v_diff := v_diff | (ascii(substr(a, i, 1)) # ascii(substr(b, i, 1)));
  END LOOP;
  RETURN v_diff = 0;
END;
$$ LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, public;

-- AuditCorrectionLedger Table
CREATE TABLE IF NOT EXISTS public."AuditCorrectionLedger" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "tableName" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "correctionType" TEXT NOT NULL,
  "previousState" JSONB NOT NULL,
  "correctedState" JSONB NOT NULL,
  "justification" TEXT NOT NULL,
  "authorizedByAdminId" TEXT NOT NULL,
  "clientIp" TEXT,
  "signatureHash" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Revoke direct mutation from app_user
REVOKE ALL ON TABLE public."AuditCorrectionLedger" FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public."AuditCorrectionLedger" FROM app_user;
    GRANT SELECT ON TABLE public."AuditCorrectionLedger" TO app_user;
  END IF;
END $$;

-- Hardened Canonical Double-Hash HMAC Verification Procedure
CREATE OR REPLACE FUNCTION record_audit_ledger_correction(
  p_table_name text,
  p_record_id text,
  p_correction_type text,
  p_previous_state jsonb,
  p_corrected_state jsonb,
  p_justification text,
  p_admin_id text,
  p_client_ip text,
  p_timestamp timestamptz,
  p_auth_signature text
)
RETURNS uuid AS $$
DECLARE
  v_new_id uuid;
  v_secret text;
  v_prev_hash text;
  v_curr_hash text;
  v_just_hash text;
  v_payload text;
  v_expected_sig text;
BEGIN
  -- 1. Input validation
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
  IF p_timestamp IS NULL THEN
    RAISE EXCEPTION 'Timestamp is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_auth_signature IS NULL OR length(trim(p_auth_signature)) = 0 THEN
    RAISE EXCEPTION 'Cryptographic signature is required for audit ledger corrections' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- 2. Anti-Replay Freshness Check (+/- 5 minutes)
  IF abs(extract(epoch from (clock_timestamp() - p_timestamp))) > 300 THEN
    RAISE EXCEPTION 'Signature rejected: timestamp outside valid anti-replay window (+/- 5 minutes)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 3. Prevent Signature Reuse
  IF EXISTS (SELECT 1 FROM public."_used_audit_signatures" WHERE "signature_hash" = p_auth_signature) THEN
    RAISE EXCEPTION 'Signature replay rejected: this audit signature has already been consumed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 4. Retrieve Secret from Private Vault
  SELECT "secret_value" INTO v_secret
  FROM public."_audit_security_vault"
  WHERE "key_name" = 'audit_hmac_key';

  IF v_secret IS NULL THEN
    RAISE EXCEPTION 'Internal security error: audit vault key not configured' USING ERRCODE = 'config_file_error';
  END IF;

  -- 5. Deterministic Canonical Digest Serialization
  v_prev_hash := encode(digest(convert_to(p_previous_state::text, 'UTF8'), 'sha256'), 'hex');
  v_curr_hash := encode(digest(convert_to(p_corrected_state::text, 'UTF8'), 'sha256'), 'hex');
  v_just_hash := encode(digest(convert_to(trim(p_justification), 'UTF8'), 'sha256'), 'hex');

  v_payload := trim(p_admin_id) || ':' || trim(p_table_name) || ':' || trim(p_record_id) || ':' || 
               trim(p_correction_type) || ':' || v_prev_hash || ':' || v_curr_hash || ':' || 
               v_just_hash || ':' || to_char(p_timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');

  v_expected_sig := encode(hmac(convert_to(v_payload, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256'), 'hex');

  -- 6. Genuinely Constant-Time Comparison
  IF NOT timing_safe_compare(p_auth_signature, v_expected_sig) THEN
    RAISE EXCEPTION 'Authorization failure: Cryptographic signature mismatch. Forged audit correction attempt rejected.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 7. Record signature consumption
  INSERT INTO public."_used_audit_signatures" ("signature_hash", "used_at")
  VALUES (p_auth_signature, clock_timestamp());

  -- 8. Write to Immutable Correction Ledger
  INSERT INTO public."AuditCorrectionLedger" (
    "tableName", "recordId", "correctionType", "previousState",
    "correctedState", "justification", "authorizedByAdminId", "clientIp", "signatureHash", "createdAt"
  ) VALUES (
    trim(p_table_name), trim(p_record_id), trim(p_correction_type), p_previous_state,
    p_corrected_state, trim(p_justification), trim(p_admin_id), p_client_ip, p_auth_signature, clock_timestamp()
  ) RETURNING "id" INTO v_new_id;

  RETURN v_new_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

REVOKE ALL ON FUNCTION record_audit_ledger_correction(text, text, text, jsonb, jsonb, text, text, text, timestamptz, text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION record_audit_ledger_correction(text, text, text, jsonb, jsonb, text, text, text, timestamptz, text) TO app_user;
  END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 3. F-06: PAYMENTRECORD REVERSAL AUTHORIZATION & FINANCIAL STATE MACHINE
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public."_consumed_payment_reversals" (
  "receipt_id" TEXT NOT NULL,
  "payment_record_id" TEXT NOT NULL,
  "reversed_amount" NUMERIC NOT NULL,
  "consumed_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("receipt_id", "payment_record_id")
);

REVOKE ALL ON TABLE public."_consumed_payment_reversals" FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE public."_consumed_payment_reversals" FROM app_user;
  END IF;
END $$;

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

  -- Rule 2: Reversal Protection
  -- A reduction of paidAmount or reversion from 'paid' status is permitted ONLY IF accompanied
  -- by an exact matching ReceiptSubmission record in 'cancelled' status in the active transaction.
  -- Supports BOTH regular receipts and multi-installment balloon payment receipts!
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
      AND r."cancelledAt" >= (clock_timestamp() - INTERVAL '60 seconds')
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
        AND r."cancelledAt" >= (clock_timestamp() - INTERVAL '60 seconds')
      ORDER BY r."cancelledAt" DESC
      LIMIT 1;
    END IF;

    IF v_matching_receipt.id IS NULL THEN
      RAISE EXCEPTION 'Financial History Protection: Unauthorized reduction of paidAmount on PaymentRecord ID %. Reversal requires an exact matching ReceiptSubmission record where paymentRecordId = %, bookingId = %, status = "cancelled", and amount = % (attempted reduction: %).',
        OLD.id, OLD.id, OLD."bookingId", v_delta, v_delta
        USING ERRCODE = 'restrict_violation';
    END IF;

    -- Enforce Single-Use Consumption: Cannot reuse the same cancelled receipt for the same PaymentRecord twice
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

DROP TRIGGER IF EXISTS trg_payment_record_update_guard ON "PaymentRecord";
CREATE TRIGGER trg_payment_record_update_guard
  BEFORE UPDATE ON "PaymentRecord"
  FOR EACH ROW EXECUTE FUNCTION trg_payment_record_financial_guard();

-- Never delete paid records
CREATE OR REPLACE FUNCTION trg_payment_record_delete_guard()
RETURNS trigger AS $$
BEGIN
  IF OLD."paidAmount" > 0 OR OLD."status" = 'paid' THEN
    RAISE EXCEPTION 'Financial History Protection: Cannot delete PaymentRecord ID % because it records paid funds of PKR %.', OLD.id, OLD."paidAmount"
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_payment_record_delete_guard ON "PaymentRecord";
CREATE TRIGGER trg_payment_record_delete_guard
  BEFORE DELETE ON "PaymentRecord"
  FOR EACH ROW EXECUTE FUNCTION trg_payment_record_delete_guard();


-- ------------------------------------------------------------------------------
-- 4. F-04: CUSTOMERDOCUMENT EFFECTIVE RLS (PERMISSIVE + RESTRICTIVE PAIR)
-- ------------------------------------------------------------------------------
ALTER TABLE "CustomerDocument" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_document_insert_permissive ON "CustomerDocument";
DROP POLICY IF EXISTS customer_document_select_permissive ON "CustomerDocument";
DROP POLICY IF EXISTS customer_document_applicant_photo_restrictive ON "CustomerDocument";

-- Permissive Policy: Authorizes staff to insert customer documents
CREATE POLICY customer_document_insert_permissive ON "CustomerDocument"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND current_setting('app.can_create_customer', true) = 'true'
    )
  );

-- Permissive Policy: Read access for authenticated staff and linked members
CREATE POLICY customer_document_select_permissive ON "CustomerDocument"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND EXISTS (
        SELECT 1 FROM "Booking" b
        JOIN "Plot" p ON p.id = b."plotId"
        JOIN "BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b."customerId" = "CustomerDocument"."customerId"
          AND ba."adminId" = current_setting('app.current_admin_id', true)
      )
    )
    OR (
      current_setting('app.current_role', true) = 'member'
      AND "customerId" = current_setting('app.current_customer_id', true)
    )
  );

-- Restrictive Policy: Strictly requires Applicant Photo (cannot be bypassed by permissive policies)
CREATE POLICY customer_document_applicant_photo_restrictive ON "CustomerDocument"
  AS RESTRICTIVE
  FOR INSERT
  TO PUBLIC
  WITH CHECK ("type" = 'applicant_photo'::"DocumentType");

-- Defense-in-depth trigger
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


-- ------------------------------------------------------------------------------
-- 5. F-02/F-05: RECEIPTNUMBERRESERVATION STATE MACHINE & ADVISORY LOCKING
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX IF NOT EXISTS "idx_receipt_reservation_unique_normalized" 
ON "ReceiptNumberReservation" (LOWER(TRIM("slipNumber")));

CREATE OR REPLACE FUNCTION trg_receipt_reservation_guard()
RETURNS trigger AS $$
BEGIN
  -- Prevent altering the reserved slip number
  IF LOWER(TRIM(OLD."slipNumber")) <> LOWER(TRIM(NEW."slipNumber")) THEN
    RAISE EXCEPTION 'Immutable Field: Cannot alter slipNumber of an existing reservation.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Invariant: Once CONSUMED, cannot be changed back to RESERVED or ABANDONED
  IF OLD."status" = 'CONSUMED' AND NEW."status" <> 'CONSUMED' THEN
    RAISE EXCEPTION 'State Invariant: A consumed receipt reservation cannot be reset or un-consumed.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Invariant: Once CONSUMED and assigned, receiptId cannot be altered or swapped
  IF OLD."status" = 'CONSUMED' AND OLD."receiptId" IS NOT NULL AND NEW."receiptId" IS DISTINCT FROM OLD."receiptId" THEN
    RAISE EXCEPTION 'State Invariant: A consumed receipt reservation cannot be reassigned to another receipt ID.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Invariant: ABANDONED reservation cannot be consumed directly
  IF OLD."status" = 'ABANDONED' AND NEW."status" = 'CONSUMED' THEN
    RAISE EXCEPTION 'State Invariant: An abandoned reservation cannot be directly consumed.'
      USING ERRCODE = 'restrict_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_reservation_state_guard ON "ReceiptNumberReservation";
CREATE TRIGGER trg_reservation_state_guard
  BEFORE UPDATE ON "ReceiptNumberReservation"
  FOR EACH ROW EXECUTE FUNCTION trg_receipt_reservation_guard();

-- Restrict column UPDATE privileges for app_user
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE UPDATE ON "ReceiptNumberReservation" FROM app_user;
    GRANT UPDATE ("status", "receiptId", "updatedAt") ON "ReceiptNumberReservation" TO app_user;
    REVOKE DELETE ON "ReceiptNumberReservation" FROM app_user;
  END IF;
END $$;

-- Cross-Table Advisory Locking & Single-Use Conditional Consumption Trigger
CREATE OR REPLACE FUNCTION trg_enforce_receipt_number_uniqueness()
RETURNS trigger AS $$
DECLARE
  v_normalized_slip text;
  v_res_status "ReceiptNumberReservationStatus";
BEGIN
  v_normalized_slip := LOWER(TRIM(NEW."slipNumber"));
  
  -- Acquire Transaction Advisory Lock to eliminate concurrent reservation race conditions
  PERFORM pg_advisory_xact_lock(hashtext('receipt_reservation_lock'));

  -- Cross-table uniqueness check against other table
  IF TG_TABLE_NAME = 'ReceiptSubmission' THEN
    IF EXISTS (SELECT 1 FROM public."ManualReceipt" WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip) THEN
      RAISE EXCEPTION 'Cross-Table Collision: Slip number % already exists in ManualReceipt.', NEW."slipNumber"
        USING ERRCODE = 'unique_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'ManualReceipt' THEN
    IF EXISTS (SELECT 1 FROM public."ReceiptSubmission" WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip) THEN
      RAISE EXCEPTION 'Cross-Table Collision: Slip number % already exists in ReceiptSubmission.', NEW."slipNumber"
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  -- Atomic Reservation Consumption Check
  IF NEW."slipNumber" IS NOT NULL THEN
    SELECT "status" INTO v_res_status
    FROM public."ReceiptNumberReservation"
    WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip
    FOR UPDATE;

    IF v_res_status IS NOT NULL THEN
      IF v_res_status = 'CONSUMED' THEN
        -- If already consumed by THIS receipt on re-save, allow; otherwise block
        IF TG_TABLE_NAME = 'ReceiptSubmission' AND NOT EXISTS (
          SELECT 1 FROM public."ReceiptNumberReservation" 
          WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip AND "receiptId" = NEW.id
        ) THEN
          RAISE EXCEPTION 'Reservation Conflict: Slip number % is already CONSUMED by another receipt.', NEW."slipNumber"
            USING ERRCODE = 'unique_violation';
        END IF;
      ELSIF v_res_status = 'ABANDONED' THEN
        RAISE EXCEPTION 'Reservation Conflict: Slip number % has been ABANDONED and cannot be used.', NEW."slipNumber"
          USING ERRCODE = 'restrict_violation';
      ELSE
        -- Automatically mark reservation as CONSUMED
        UPDATE public."ReceiptNumberReservation"
        SET "status" = 'CONSUMED',
            "receiptId" = NEW.id,
            "updatedAt" = clock_timestamp()
        WHERE LOWER(TRIM("slipNumber")) = v_normalized_slip;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_receipt_submission_slip_guard ON "ReceiptSubmission";
CREATE TRIGGER trg_receipt_submission_slip_guard
  BEFORE INSERT OR UPDATE OF "slipNumber" ON "ReceiptSubmission"
  FOR EACH ROW EXECUTE FUNCTION trg_enforce_receipt_number_uniqueness();

DROP TRIGGER IF EXISTS trg_manual_receipt_slip_guard ON "ManualReceipt";
CREATE TRIGGER trg_manual_receipt_slip_guard
  BEFORE INSERT OR UPDATE OF "slipNumber" ON "ManualReceipt"
  FOR EACH ROW EXECUTE FUNCTION trg_enforce_receipt_number_uniqueness();


-- ------------------------------------------------------------------------------
-- 6. F-03 & F-07: CUSTOMER STRIKE IMMUTABILITY & CUSTOMER RETENTION
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_customer_strike_guard()
RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'CustomerStrike Immutability: Strike records cannot be altered or downgraded once issued.'
      USING ERRCODE = 'restrict_violation';
  ELSIF TG_OP = 'DELETE' THEN
    IF current_setting('app.current_role', true) <> 'super_admin' THEN
      RAISE EXCEPTION 'Permission Denied: Only Super Admin may delete a CustomerStrike record.'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_customer_strike_immutability ON "CustomerStrike";
CREATE TRIGGER trg_customer_strike_immutability
  BEFORE UPDATE OR DELETE ON "CustomerStrike"
  FOR EACH ROW EXECUTE FUNCTION trg_customer_strike_guard();

-- Customer Purge Retention Guard: Protect financial history
CREATE OR REPLACE FUNCTION trg_customer_purge_protection()
RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Booking" WHERE "customerId" = OLD.id) OR
     EXISTS (SELECT 1 FROM "ReceiptSubmission" WHERE "customerId" = OLD.id) OR
     EXISTS (SELECT 1 FROM "CustomerDocument" WHERE "customerId" = OLD.id) THEN
    RAISE EXCEPTION 'Customer Retention Violation [PV-CUST-001]: Cannot delete customer % while active bookings, receipts, or customer documents exist.', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_customer_purge_protection ON "Customer";
CREATE TRIGGER trg_customer_purge_protection
  BEFORE DELETE ON "Customer"
  FOR EACH ROW EXECUTE FUNCTION trg_customer_purge_protection();


-- ------------------------------------------------------------------------------
-- 7. AUDITENTRY IMMUTABILITY GUARD
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION trg_audit_entry_immutable_guard()
RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Audit Immutability Violation: AuditEntry records are strictly append-only and cannot be updated or deleted.'
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

DROP TRIGGER IF EXISTS trg_audit_entry_immutable ON "AuditEntry";
CREATE TRIGGER trg_audit_entry_immutable
  BEFORE UPDATE OR DELETE ON "AuditEntry"
  FOR EACH ROW EXECUTE FUNCTION trg_audit_entry_immutable_guard();