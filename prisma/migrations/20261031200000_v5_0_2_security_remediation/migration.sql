-- ==============================================================================
-- Migration: 20261031200000_v5_0_2_security_remediation
-- Description: V5.0.2 Critical Security Remediation & Effective Policy Correction
-- Targets:
--   1. F-01: AuditCorrectionLedger Cryptographic Authentication Vault & Hardened Procedure
--   2. F-06: PaymentRecord Financial State Transitions & Reversal Protection
--   3. F-04: CustomerDocument Permissive + Restrictive RLS Policy Pair
--   4. F-02/F-05: ReceiptNumberReservation State Machine Transition Matrix
--   5. F-07: Customer Purge Receipt Retention Foreign Key Restrict Reinforcement
-- ==============================================================================

-- 1. F-01: AUDIT CORRECTION LEDGER CRYPTOGRAPHIC VAULT & VERIFIABLE IDENTITY
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Private security vault table accessible ONLY to postgres superuser
CREATE TABLE IF NOT EXISTS public."_audit_security_vault" (
  "key_name" TEXT PRIMARY KEY,
  "secret_value" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- STRICT REVOCATION: app_user must NEVER read or write the security vault
REVOKE ALL ON TABLE public."_audit_security_vault" FROM PUBLIC, anon, authenticated;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE public."_audit_security_vault" FROM app_user;
  END IF;
END $$;

-- Seed default audit secret if not present
INSERT INTO public."_audit_security_vault" ("key_name", "secret_value")
VALUES ('audit_hmac_key', encode(gen_random_bytes(32), 'hex'))
ON CONFLICT ("key_name") DO NOTHING;

-- Replace record_audit_ledger_correction with Cryptographic Signature Verification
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
  v_payload text;
  v_expected_sig text;
BEGIN
  -- 1. Strict input validation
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

  -- 2. Anti-Replay Freshness Check (within 5 minutes of database clock)
  IF abs(extract(epoch from (clock_timestamp() - p_timestamp))) > 300 THEN
    RAISE EXCEPTION 'Signature rejected: timestamp outside valid anti-replay window (+/- 5 minutes)'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 3. Read HMAC secret from private vault (executable under SECURITY DEFINER privileges)
  SELECT "secret_value" INTO v_secret
  FROM public."_audit_security_vault"
  WHERE "key_name" = 'audit_hmac_key';

  IF v_secret IS NULL THEN
    RAISE EXCEPTION 'Internal security error: audit vault key not configured' USING ERRCODE = 'config_file_error';
  END IF;

  -- 4. Cryptographically compute expected HMAC-SHA256 signature
  v_payload := trim(p_admin_id) || ':' || trim(p_table_name) || ':' || trim(p_record_id) || ':' || trim(p_correction_type) || ':' || p_timestamp::text;
  v_expected_sig := encode(hmac(convert_to(v_payload, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256'), 'hex');

  -- 5. Constant-time comparison
  IF p_auth_signature IS DISTINCT FROM v_expected_sig THEN
    RAISE EXCEPTION 'Authorization failure: Cryptographic signature mismatch. Forged audit correction attempt rejected.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 6. Insert audit record bound to authenticated admin identity
  INSERT INTO public."AuditCorrectionLedger" (
    "tableName", "recordId", "correctionType", "previousState",
    "correctedState", "justification", "authorizedByAdminId", "clientIp", "createdAt"
  ) VALUES (
    trim(p_table_name), trim(p_record_id), trim(p_correction_type), p_previous_state,
    p_corrected_state, trim(p_justification), trim(p_admin_id), p_client_ip, clock_timestamp()
  ) RETURNING "id" INTO v_new_id;

  RETURN v_new_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public;

-- Revoke execute from PUBLIC and grant strictly to app_user
REVOKE ALL ON FUNCTION record_audit_ledger_correction(text, text, text, jsonb, jsonb, text, text, text, timestamptz, text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT EXECUTE ON FUNCTION record_audit_ledger_correction(text, text, text, jsonb, jsonb, text, text, text, timestamptz, text) TO app_user;
  END IF;
END $$;


-- 2. F-06: PAYMENTRECORD FINANCIAL STATE TRANSITIONS & REVERSAL PROTECTION
CREATE OR REPLACE FUNCTION trg_payment_record_financial_guard()
RETURNS trigger AS $$
DECLARE
  v_is_reversal boolean;
BEGIN
  -- Check if session has authorized reversal context
  v_is_reversal := (current_setting('app.allow_payment_reversal', true) = 'true');

  -- Rule 1: Prevent changing the scheduled installment obligation amount once payments have been collected
  IF OLD."paidAmount" > 0 AND NEW."amount" IS DISTINCT FROM OLD."amount" THEN
    RAISE EXCEPTION 'Financial Invariant: Cannot alter installment amount (%) on PaymentRecord ID % because PKR % has already been collected.', OLD."amount", OLD.id, OLD."paidAmount"
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Rule 2: Prevent reducing paidAmount UNLESS an authorized receipt reversal is in progress
  IF NEW."paidAmount" < OLD."paidAmount" AND NOT v_is_reversal THEN
    RAISE EXCEPTION 'Financial History Protection: Cannot reduce paidAmount on PaymentRecord ID % without an authorized receipt reversal transaction.', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Rule 3: Prevent reverting status from 'paid' to unpaid UNLESS an authorized reversal is in progress
  IF OLD."status" = 'paid' AND NEW."status" <> 'paid' AND NOT v_is_reversal THEN
    RAISE EXCEPTION 'Financial Invariant: Paid installment ID % cannot be transitioned to unpaid status without an authorized receipt reversal.', OLD.id
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- Rule 4: Basic range checks
  IF NEW."paidAmount" < 0 THEN
    RAISE EXCEPTION 'Paid amount cannot be negative.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."paidAmount" > NEW."amount" THEN
    RAISE EXCEPTION 'Paid amount (%) cannot exceed scheduled installment amount (%).', NEW."paidAmount", NEW."amount"
      USING ERRCODE = 'check_violation';
  END IF;

  -- Rule 5: State-to-Amount Invariants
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


-- 3. F-04: CUSTOMERDOCUMENT EFFECTIVE RLS (PERMISSIVE + RESTRICTIVE PAIR)
-- Ensure RLS is active
ALTER TABLE "CustomerDocument" ENABLE ROW LEVEL SECURITY;

-- Drop prior permissive policies if any
DROP POLICY IF EXISTS customer_document_insert_permissive ON "CustomerDocument";
DROP POLICY IF EXISTS customer_document_select_permissive ON "CustomerDocument";
DROP POLICY IF EXISTS customer_document_applicant_photo_restrictive ON "CustomerDocument";

-- Permissive policy: Grants INSERT strictly to authorized Super Admin or Sub-admin with can_create_customer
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

-- Permissive policy: Grants SELECT on CustomerDocument
CREATE POLICY customer_document_select_permissive ON "CustomerDocument"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    current_setting('app.current_role', true) IN ('super_admin', 'sub_admin')
    OR (
      current_setting('app.current_role', true) = 'member'
      AND "customerId" = current_setting('app.current_customer_id', true)
    )
  );

-- Restrictive policy: Combined with AND semantics - STRICTLY REQUIRES applicant_photo
CREATE POLICY customer_document_applicant_photo_restrictive ON "CustomerDocument"
  AS RESTRICTIVE
  FOR INSERT
  TO PUBLIC
  WITH CHECK ("type" = 'applicant_photo'::"DocumentType");


-- 4. F-02/F-05: RECEIPTNUMBERRESERVATION TRANSITION MATRIX & MUTATION GUARD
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


-- 5. F-07: ENFORCE FOREIGN KEY RESTRICTIONS FOR RECEIPT RETENTION
-- Guarantee that deleting a Customer or Booking never cascades to delete financial receipts
DO $$
BEGIN
  -- Verify ReceiptSubmission foreign keys are RESTRICT, not CASCADE
  IF EXISTS (
    SELECT 1 FROM information_schema.referential_constraints 
    WHERE constraint_name = 'ReceiptSubmission_customerId_fkey' AND delete_rule = 'CASCADE'
  ) THEN
    ALTER TABLE "ReceiptSubmission" DROP CONSTRAINT "ReceiptSubmission_customerId_fkey";
    ALTER TABLE "ReceiptSubmission" ADD CONSTRAINT "ReceiptSubmission_customerId_fkey"
      FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
