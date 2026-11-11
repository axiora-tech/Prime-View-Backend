-- ==============================================================================
-- Migration: 20261111120000_payment_rls_and_scope_hardening
-- Description: Complete Payment, Receipt, Audit, PlotStatusHistory, Block, Document,
--              Strike, ManualReceipt, Reservation, and Idempotency RLS remediation.
--   A. Fix ReceiptSubmission, Block, PlotStatusHistory, AuditEntry, SocietyDocument,
--      CustomerStrike RLS policies without relaxing security guarantees.
--   C. Tighten over-permissive RLS on PaymentAllocation, ManualReceipt,
--      ReceiptApprovalIdempotency, ReceiptNumberReservation.
--   E. Enforce assigned-block & permission isolation on Booking INSERT/SELECT/DELETE
--      and ReceiptSubmission UPDATE (trigger + policy).
-- ==============================================================================

-- 0. Ensure app_user has required table DML privileges and client-facing roles do not
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
      public."ReceiptSubmission",
      public."SocietyDocument",
      public."CustomerStrike",
      public."PaymentAllocation",
      public."ManualReceipt",
      public."ReceiptApprovalIdempotency",
      public."ReceiptNumberReservation",
      public."Booking"
    TO app_user;

    -- Preserve least-privilege DML on configuration & append-only audit/history tables (20261103030000)
    REVOKE DELETE, TRUNCATE ON TABLE public."Block" FROM app_user;
    GRANT SELECT, INSERT, UPDATE ON TABLE public."Block" TO app_user;

    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE
      public."PlotStatusHistory",
      public."AuditEntry"
    FROM app_user;
    GRANT SELECT, INSERT ON TABLE
      public."PlotStatusHistory",
      public."AuditEntry"
    TO app_user;
  END IF;

  REVOKE ALL ON TABLE
    public."ManualReceipt",
    public."ReceiptApprovalIdempotency",
    public."ReceiptNumberReservation",
    public."PaymentAllocation",
    public."ReceiptSubmission",
    public."SocietyDocument",
    public."CustomerStrike",
    public."PlotStatusHistory",
    public."AuditEntry",
    public."Block",
    public."Booking"
  FROM PUBLIC;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE
      public."ManualReceipt",
      public."ReceiptApprovalIdempotency",
      public."ReceiptNumberReservation"
    FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE
      public."ManualReceipt",
      public."ReceiptApprovalIdempotency",
      public."ReceiptNumberReservation"
    FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE ALL ON TABLE
      public."ManualReceipt",
      public."ReceiptApprovalIdempotency",
      public."ReceiptNumberReservation"
    FROM service_role;
  END IF;
END $$;

-- 1. Guarantee ENABLE + FORCE ROW LEVEL SECURITY on all governed tables
ALTER TABLE public."Block" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Block" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."PlotStatusHistory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PlotStatusHistory" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."AuditEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AuditEntry" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."ReceiptSubmission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ReceiptSubmission" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."SocietyDocument" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SocietyDocument" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."CustomerStrike" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerStrike" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."PaymentAllocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PaymentAllocation" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."ManualReceipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ManualReceipt" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."ReceiptApprovalIdempotency" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ReceiptApprovalIdempotency" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."ReceiptNumberReservation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ReceiptNumberReservation" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."Booking" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Booking" FORCE ROW LEVEL SECURITY;

-- ==============================================================================
-- A1. BLOCK SELECT FOR MEMBERS (OWN BOOKINGS / OWNED PLOTS ONLY)
-- ==============================================================================
DROP POLICY IF EXISTS "block_member_select_policy" ON public."Block";
CREATE POLICY "block_member_select_policy" ON public."Block"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        WHERE p."blockId" = public."Block".id
          AND b."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      )
      OR EXISTS (
        SELECT 1
        FROM public."Plot" p2
        WHERE p2."blockId" = public."Block".id
          AND p2."currentOwnerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
  );

-- ==============================================================================
-- A2. PLOTSTATUSHISTORY (INSERT...RETURNING FOR AUTHORIZED SUB-ADMIN; STRICT SELECT)
-- ==============================================================================
DROP POLICY IF EXISTS "Sub-admins can view plot status history for assigned blocks" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "Sub-admins can insert plot status history" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_select" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_insert" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_select_policy" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_insert_policy" ON public."PlotStatusHistory";

CREATE POLICY "plot_status_history_insert_policy" ON public."PlotStatusHistory"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_reserve', true), '') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = public."PlotStatusHistory"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "plot_status_history_select_policy" ON public."PlotStatusHistory"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = public."PlotStatusHistory"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
      AND (
        NULLIF(current_setting('app.can_view_sales_history', true), '') = 'true'
        -- Allow INSERT ... RETURNING in-memory slot (before heap placement, ctid = '(4294967295,0)')
        -- for authorized booking/reservation/receipt sub-admins without exposing historical rows on SELECT
        OR (
          public."PlotStatusHistory".ctid = '(4294967295,0)'::tid
          AND (
            NULLIF(current_setting('app.can_book', true), '') = 'true'
            OR NULLIF(current_setting('app.can_reserve', true), '') = 'true'
            OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
          )
        )
      )
    )
  );

-- ==============================================================================
-- A3. AUDITENTRY (CUSTOMER & STAFF INSERT + RETURNING WITHOUT UNRESTRICTED READ)
-- ==============================================================================
DROP POLICY IF EXISTS "audit_entry_select_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_select_scope" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_insert_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_insert_scope" ON public."AuditEntry";

CREATE POLICY "audit_entry_insert_policy" ON public."AuditEntry"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "actorId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND "actorRole" IN ('customer', 'member')
    )
  );

CREATE POLICY "audit_entry_select_policy" ON public."AuditEntry"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    -- Allow INSERT ... RETURNING in-memory slot (ctid = '(4294967295,0)')
    -- only for rows authored by this exact actor without exposing historical rows on SELECT
    OR (
      public."AuditEntry".ctid = '(4294967295,0)'::tid
      AND (
        (
          NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
          AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
          AND "actorId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
        OR (
          NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
          AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
          AND "actorId" = NULLIF(current_setting('app.current_customer_id', true), '')
          AND "actorRole" IN ('customer', 'member')
        )
      )
    )
  );

-- ==============================================================================
-- A4 & E. RECEIPTSUBMISSION (DROP EMPTY-ROLE LEAK; MEMBER PENDING INSERT ONLY;
--         BLOCK-SCOPED STAFF VERIFY/REJECT/CANCEL; TRIGGER GUARD ON UPDATE)
-- ==============================================================================
DROP POLICY IF EXISTS "receipt_submission_select_scope" ON public."ReceiptSubmission";
DROP POLICY IF EXISTS "receipt_submission_select_policy" ON public."ReceiptSubmission";
DROP POLICY IF EXISTS "receipt_submission_insert_policy" ON public."ReceiptSubmission";
DROP POLICY IF EXISTS "receipt_submission_update_policy" ON public."ReceiptSubmission";

CREATE POLICY "receipt_submission_select_policy" ON public."ReceiptSubmission"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "receipt_submission_insert_policy" ON public."ReceiptSubmission"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND "status" = 'pending'
      AND "verifiedByAdminId" IS NULL
      AND "verifiedAt" IS NULL
      AND "slipNumber" IS NULL
      AND "integrityHash" IS NULL
      AND "hashKeyVersion" IS NULL
      AND "cancelledAt" IS NULL
      AND "cancelledByAdminId" IS NULL
      AND "paymentReversedAt" IS NULL
      AND "paymentReversedByAdminId" IS NULL
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND b."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND b."customerId" = public."ReceiptSubmission"."customerId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "receipt_submission_update_policy" ON public."ReceiptSubmission"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE OR REPLACE FUNCTION public.guard_receipt_submission_role()
RETURNS TRIGGER AS $$
DECLARE
  v_role text;
  v_perms jsonb;
  v_can_verify boolean;
  v_can_create_cust boolean;
BEGIN
  IF current_user = 'app_user' OR NULLIF(current_setting('app.current_role', true), '') IS NOT NULL THEN
    v_role := NULLIF(current_setting('app.current_role', true), '');

    IF v_role = 'super_admin' THEN
      IF NEW.id IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION 'ReceiptSubmission update rejected: id is immutable'
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF v_role = 'sub_admin' THEN
      v_perms := COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb;
      v_can_verify := (v_perms ->> 'can_verify_receipts') = 'true';
      v_can_create_cust := (NULLIF(current_setting('app.can_create_customer', true), '') = 'true')
        OR ((v_perms ->> 'can_create_customer') = 'true');

      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW."bookingId" IS DISTINCT FROM OLD."bookingId"
         OR NEW.amount IS DISTINCT FROM OLD.amount
         OR NEW."paymentRecordId" IS DISTINCT FROM OLD."paymentRecordId"
         OR NEW."paymentKind" IS DISTINCT FROM OLD."paymentKind"
         OR NEW."paymentDate" IS DISTINCT FROM OLD."paymentDate"
         OR NEW."transactionRef" IS DISTINCT FROM OLD."transactionRef"
         OR NEW."depositoryBank" IS DISTINCT FROM OLD."depositoryBank"
         OR NEW."receiptFileUrl" IS DISTINCT FROM OLD."receiptFileUrl"
         OR NEW."previewData" IS DISTINCT FROM OLD."previewData"
         OR NEW."uploadedAt" IS DISTINCT FROM OLD."uploadedAt"
         OR NEW."replacesReceiptId" IS DISTINCT FROM OLD."replacesReceiptId"
         OR NEW."paymentReversedAt" IS DISTINCT FROM OLD."paymentReversedAt"
         OR NEW."paymentReversedByAdminId" IS DISTINCT FROM OLD."paymentReversedByAdminId"
         OR NEW."paymentReversalReasonCode" IS DISTINCT FROM OLD."paymentReversalReasonCode" THEN
        RAISE EXCEPTION 'ReceiptSubmission update rejected: core submission, payment, and reversal fields are immutable for sub_admin'
          USING ERRCODE = '42501';
      END IF;

      -- Customer merge (completeRegistration) may reassign customerId within the same booking ONLY with can_create_customer
      IF NEW."customerId" IS DISTINCT FROM OLD."customerId" AND NOT v_can_create_cust THEN
        RAISE EXCEPTION 'ReceiptSubmission update rejected: can_create_customer required to reassign customerId during merge'
          USING ERRCODE = '42501';
      END IF;

      -- All status/verification/cancellation/cryptographic/snapshot edits require can_verify_receipts
      IF (
        NEW.status IS DISTINCT FROM OLD.status
        OR NEW."verifiedByAdminId" IS DISTINCT FROM OLD."verifiedByAdminId"
        OR NEW."verifiedAt" IS DISTINCT FROM OLD."verifiedAt"
        OR NEW."rejectionReason" IS DISTINCT FROM OLD."rejectionReason"
        OR NEW."slipNumber" IS DISTINCT FROM OLD."slipNumber"
        OR NEW."slipNumberFormatVersion" IS DISTINCT FROM OLD."slipNumberFormatVersion"
        OR NEW."securityHash" IS DISTINCT FROM OLD."securityHash"
        OR NEW."verificationToken" IS DISTINCT FROM OLD."verificationToken"
        OR NEW."qrTarget" IS DISTINCT FROM OLD."qrTarget"
        OR NEW."integrityHash" IS DISTINCT FROM OLD."integrityHash"
        OR NEW."hashKeyVersion" IS DISTINCT FROM OLD."hashKeyVersion"
        OR NEW."memberNameSnapshot" IS DISTINCT FROM OLD."memberNameSnapshot"
        OR NEW."membershipNumberSnapshot" IS DISTINCT FROM OLD."membershipNumberSnapshot"
        OR NEW."cnicLast4Snapshot" IS DISTINCT FROM OLD."cnicLast4Snapshot"
        OR NEW."plotNumberSnapshot" IS DISTINCT FROM OLD."plotNumberSnapshot"
        OR NEW."blockNameSnapshot" IS DISTINCT FROM OLD."blockNameSnapshot"
        OR NEW."amountSnapshot" IS DISTINCT FROM OLD."amountSnapshot"
        OR NEW."paymentDateSnapshot" IS DISTINCT FROM OLD."paymentDateSnapshot"
        OR NEW."paymentRecordIdSnapshot" IS DISTINCT FROM OLD."paymentRecordIdSnapshot"
        OR NEW."issuedByNameSnapshot" IS DISTINCT FROM OLD."issuedByNameSnapshot"
        OR NEW."issuedAtSnapshot" IS DISTINCT FROM OLD."issuedAtSnapshot"
        OR NEW."cancelledAt" IS DISTINCT FROM OLD."cancelledAt"
        OR NEW."cancelledByAdminId" IS DISTINCT FROM OLD."cancelledByAdminId"
        OR NEW."cancellationReasonCode" IS DISTINCT FROM OLD."cancellationReasonCode"
        OR NEW."cancellationReason" IS DISTINCT FROM OLD."cancellationReason"
      ) AND NOT v_can_verify THEN
        RAISE EXCEPTION 'Privilege escalation rejected: sub_admin without can_verify_receipts cannot alter receipt verification, cryptographic, snapshot, or cancellation state'
          USING ERRCODE = '42501';
      END IF;

      -- Once slip/QR/snapshot fields are minted, sub_admin cannot rewrite them;
      -- verifyReceipt sets integrityHash/hashKeyVersion in a second update while OLD.integrityHash IS NULL.
      IF OLD."slipNumber" IS NOT NULL AND (
        NEW."slipNumber" IS DISTINCT FROM OLD."slipNumber"
        OR NEW."slipNumberFormatVersion" IS DISTINCT FROM OLD."slipNumberFormatVersion"
        OR NEW."securityHash" IS DISTINCT FROM OLD."securityHash"
        OR NEW."verificationToken" IS DISTINCT FROM OLD."verificationToken"
        OR NEW."qrTarget" IS DISTINCT FROM OLD."qrTarget"
        OR NEW."memberNameSnapshot" IS DISTINCT FROM OLD."memberNameSnapshot"
        OR NEW."membershipNumberSnapshot" IS DISTINCT FROM OLD."membershipNumberSnapshot"
        OR NEW."cnicLast4Snapshot" IS DISTINCT FROM OLD."cnicLast4Snapshot"
        OR NEW."plotNumberSnapshot" IS DISTINCT FROM OLD."plotNumberSnapshot"
        OR NEW."blockNameSnapshot" IS DISTINCT FROM OLD."blockNameSnapshot"
        OR NEW."amountSnapshot" IS DISTINCT FROM OLD."amountSnapshot"
        OR NEW."paymentDateSnapshot" IS DISTINCT FROM OLD."paymentDateSnapshot"
        OR NEW."paymentRecordIdSnapshot" IS DISTINCT FROM OLD."paymentRecordIdSnapshot"
        OR NEW."issuedByNameSnapshot" IS DISTINCT FROM OLD."issuedByNameSnapshot"
        OR NEW."issuedAtSnapshot" IS DISTINCT FROM OLD."issuedAtSnapshot"
      ) THEN
        RAISE EXCEPTION 'ReceiptSubmission update rejected: minted slip, QR, and snapshot fields are immutable'
          USING ERRCODE = '42501';
      END IF;

      IF OLD."integrityHash" IS NOT NULL AND (
        NEW."integrityHash" IS DISTINCT FROM OLD."integrityHash"
        OR NEW."hashKeyVersion" IS DISTINCT FROM OLD."hashKeyVersion"
      ) THEN
        RAISE EXCEPTION 'ReceiptSubmission update rejected: existing integrityHash and hashKeyVersion are immutable'
          USING ERRCODE = '42501';
      END IF;

      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'ReceiptSubmission update rejected: unauthorized role "%"', COALESCE(v_role, '')
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_receipt_submission_role ON public."ReceiptSubmission";
CREATE TRIGGER trg_guard_receipt_submission_role
  BEFORE UPDATE ON public."ReceiptSubmission"
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_receipt_submission_role();

-- ==============================================================================
-- A5. SOCIETYDOCUMENT (BLOCK-SCOPED AUTHORIZED STAFF INSERT & UPDATE)
-- ==============================================================================
DROP POLICY IF EXISTS "society_document_insert_policy" ON public."SocietyDocument";
CREATE POLICY "society_document_insert_policy" ON public."SocietyDocument"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."SocietyDocument"."bookingId"
          AND b."customerId" = public."SocietyDocument"."customerId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

DROP POLICY IF EXISTS "society_document_update_policy" ON public."SocietyDocument";
CREATE POLICY "society_document_update_policy" ON public."SocietyDocument"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."SocietyDocument"."bookingId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."SocietyDocument"."bookingId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

-- ==============================================================================
-- A6. CUSTOMERSTRIKE (NARROWLY SCOPED STAFF INSERT)
-- ==============================================================================
DROP POLICY IF EXISTS "customer_strike_insert_policy" ON public."CustomerStrike";
CREATE POLICY "customer_strike_insert_policy" ON public."CustomerStrike"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_view_customers') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b."customerId" = public."CustomerStrike"."customerId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
      AND (
        public."CustomerStrike"."receiptId" IS NULL
        OR EXISTS (
          SELECT 1
          FROM public."ReceiptSubmission" r
          JOIN public."Booking" b ON b.id = r."bookingId"
          JOIN public."Plot" p ON p.id = b."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE r.id = public."CustomerStrike"."receiptId"
            AND r."customerId" = public."CustomerStrike"."customerId"
            AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
      )
    )
  );

-- ==============================================================================
-- C1. PAYMENTALLOCATION (REMOVE BLANKET SUB-ADMIN / LEGACY POLICIES)
-- ==============================================================================
DROP POLICY IF EXISTS "payment_allocation_select" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_insert" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_admin_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_member_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_admin_mutation_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_insert_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_update_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_delete_policy" ON public."PaymentAllocation";

CREATE POLICY "payment_allocation_select_policy" ON public."PaymentAllocation"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public."ReceiptSubmission" r
        WHERE r.id = public."PaymentAllocation"."receiptId"
          AND r."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public."ReceiptSubmission" r
        JOIN public."Booking" b ON b.id = r."bookingId"
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE r.id = public."PaymentAllocation"."receiptId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "payment_allocation_insert_policy" ON public."PaymentAllocation"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
      AND EXISTS (
        SELECT 1
        FROM public."ReceiptSubmission" r
        JOIN public."Booking" b ON b.id = r."bookingId"
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE r.id = public."PaymentAllocation"."receiptId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
      AND EXISTS (
        SELECT 1
        FROM public."PaymentRecord" pr
        JOIN public."Booking" b ON b.id = pr."bookingId"
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE pr.id = public."PaymentAllocation"."paymentRecordId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "payment_allocation_delete_policy" ON public."PaymentAllocation"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ==============================================================================
-- C2. MANUALRECEIPT (REPLACE PUBLIC ALLOW-ALL WITH STAFF/BLOCK-SCOPED POLICIES)
-- ==============================================================================
DROP POLICY IF EXISTS "manual_receipt_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_select_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_insert_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_update_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_delete_policy" ON public."ManualReceipt";

CREATE POLICY "manual_receipt_select_policy" ON public."ManualReceipt"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
      AND (
        "issuedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        OR (
          NULLIF(TRIM("blockName"), '') IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public."BlockAssignment" ba
            JOIN public."Block" b ON b.id = ba."blockId"
            WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
              AND LOWER(TRIM(b.name)) = LOWER(TRIM(public."ManualReceipt"."blockName"))
          )
        )
      )
    )
  );

CREATE POLICY "manual_receipt_insert_policy" ON public."ManualReceipt"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
      AND "issuedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      AND (
        NULLIF(TRIM("blockName"), '') IS NULL
        OR EXISTS (
          SELECT 1
          FROM public."BlockAssignment" ba
          JOIN public."Block" b ON b.id = ba."blockId"
          WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
            AND LOWER(TRIM(b.name)) = LOWER(TRIM(public."ManualReceipt"."blockName"))
        )
      )
    )
  );

CREATE POLICY "manual_receipt_update_policy" ON public."ManualReceipt"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
      AND (
        "issuedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        OR (
          NULLIF(TRIM("blockName"), '') IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public."BlockAssignment" ba
            JOIN public."Block" b ON b.id = ba."blockId"
            WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
              AND LOWER(TRIM(b.name)) = LOWER(TRIM(public."ManualReceipt"."blockName"))
          )
        )
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
      AND (
        "issuedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        OR (
          NULLIF(TRIM("blockName"), '') IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM public."BlockAssignment" ba
            JOIN public."Block" b ON b.id = ba."blockId"
            WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
              AND LOWER(TRIM(b.name)) = LOWER(TRIM(public."ManualReceipt"."blockName"))
          )
        )
      )
      AND (
        NULLIF(TRIM("blockName"), '') IS NULL
        OR EXISTS (
          SELECT 1
          FROM public."BlockAssignment" ba
          JOIN public."Block" b ON b.id = ba."blockId"
          WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
            AND LOWER(TRIM(b.name)) = LOWER(TRIM(public."ManualReceipt"."blockName"))
        )
      )
    )
  );

CREATE POLICY "manual_receipt_delete_policy" ON public."ManualReceipt"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ==============================================================================
-- C3 & C4. RECEIPTAPPROVALIDEMPOTENCY & RECEIPTNUMBERRESERVATION
-- (REPLACE PUBLIC ALLOW-ALL WITH STAFF-ONLY POLICIES)
-- ==============================================================================
DROP POLICY IF EXISTS "receipt_idempotency_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_select_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_insert_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_update_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_delete_policy" ON public."ReceiptApprovalIdempotency";

CREATE POLICY "receipt_idempotency_select_policy" ON public."ReceiptApprovalIdempotency"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  );

CREATE POLICY "receipt_idempotency_insert_policy" ON public."ReceiptApprovalIdempotency"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  );

CREATE POLICY "receipt_idempotency_update_policy" ON public."ReceiptApprovalIdempotency"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  );

CREATE POLICY "receipt_idempotency_delete_policy" ON public."ReceiptApprovalIdempotency"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (NULLIF(current_setting('app.current_role', true), '') = 'super_admin');

DROP POLICY IF EXISTS "receipt_reservation_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_select_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_insert_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_update_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_delete_policy" ON public."ReceiptNumberReservation";

CREATE POLICY "receipt_reservation_select_policy" ON public."ReceiptNumberReservation"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  );

CREATE POLICY "receipt_reservation_insert_policy" ON public."ReceiptNumberReservation"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  );

CREATE POLICY "receipt_reservation_update_policy" ON public."ReceiptNumberReservation"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_issue_manual_receipts') = 'true'
      )
    )
  );

CREATE POLICY "receipt_reservation_delete_policy" ON public."ReceiptNumberReservation"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (NULLIF(current_setting('app.current_role', true), '') = 'super_admin');

-- ==============================================================================
-- E. BOOKING SELECT/INSERT/DELETE BLOCK & ROLE SCOPING
-- ==============================================================================
DROP POLICY IF EXISTS "booking_select_scope" ON public."Booking";
CREATE POLICY "booking_select_scope" ON public."Booking"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = public."Booking"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

DROP POLICY IF EXISTS "booking_insert_scope" ON public."Booking";
CREATE POLICY "booking_insert_scope" ON public."Booking"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = public."Booking"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

DROP POLICY IF EXISTS "booking_delete_scope" ON public."Booking";
CREATE POLICY "booking_delete_scope" ON public."Booking"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

