-- ==============================================================================
-- Rollback Migration: 20261103030000_master_security_rls_remediation
-- Description: Complete reversal of 20261103030000_master_security_rls_remediation
-- Restores pre-migration state across all modified policies, RLS flags, and role privileges.
-- ==============================================================================

-- 1. DROP CREATED POLICIES
DROP POLICY IF EXISTS "audit_entry_select_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_insert_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "block_select_policy" ON public."Block";
DROP POLICY IF EXISTS "block_admin_mutation_policy" ON public."Block";
DROP POLICY IF EXISTS "block_assignment_select_policy" ON public."BlockAssignment";
DROP POLICY IF EXISTS "block_assignment_mutation_policy" ON public."BlockAssignment";
DROP POLICY IF EXISTS "plot_status_history_select_policy" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_insert_policy" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "payment_allocation_admin_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_member_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_admin_mutation_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "customer_select_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_insert_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_document_select_permissive" ON public."CustomerDocument";

-- 2. RESTORE ORIGINAL PRE-MIGRATION POLICIES
CREATE POLICY "audit_entry_allow_all" ON public."AuditEntry"
  FOR ALL
  TO public
  USING (true)
  WITH CHECK (true);

CREATE POLICY "customer_block_scope" ON public."Customer"
  FOR SELECT
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR id = current_setting('app.current_customer_id', true)
    OR current_setting('app.current_role', true) = ''
    OR (
      NOT EXISTS (SELECT 1 FROM public."Booking" b WHERE b."customerId" = "Customer".id)
      AND (current_setting('app.can_create_customer', true) = 'true' OR current_setting('app.can_book', true) = 'true')
    )
    OR id IN (
      SELECT "customerId" FROM public."Booking" WHERE "plotId" IN (
        SELECT id FROM public."Plot" WHERE "blockId" IN (
          SELECT "blockId" FROM public."BlockAssignment"
          WHERE "adminId" = current_setting('app.current_admin_id', true)
        )
      )
    )
    OR id IN (
      SELECT "customerId" FROM public."Reservation" WHERE "plotId" IN (
        SELECT id FROM public."Plot" WHERE "blockId" IN (
          SELECT "blockId" FROM public."BlockAssignment"
          WHERE "adminId" = current_setting('app.current_admin_id', true)
        )
      )
    )
  );

CREATE POLICY "customer_insert_scope" ON public."Customer"
  FOR INSERT
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR current_setting('app.can_create_customer', true) = 'true'
    OR current_setting('app.can_book', true) = 'true'
  );

CREATE POLICY "customer_update_scope" ON public."Customer"
  FOR UPDATE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR id = current_setting('app.current_customer_id', true)
    OR current_setting('app.current_role', true) = ''
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND current_setting('app.can_book', true) = 'true'
    )
    OR id IN (
      SELECT "customerId" FROM public."Booking" WHERE "plotId" IN (
        SELECT id FROM public."Plot" WHERE "blockId" IN (
          SELECT "blockId" FROM public."BlockAssignment"
          WHERE "adminId" = current_setting('app.current_admin_id', true)
        )
      )
    )
  );

CREATE POLICY "customer_document_select_permissive" ON public."CustomerDocument"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND EXISTS (
        SELECT 1 FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b."customerId" = "CustomerDocument"."customerId"
          AND ba."adminId" = current_setting('app.current_admin_id', true)
      )
    )
    OR (
      current_setting('app.current_role', true) = 'member'
      AND "customerId" = current_setting('app.current_customer_id', true)
    )
  );

-- 3. DISABLE / UNFORCE ROW-LEVEL SECURITY ON MODIFIED TABLES
ALTER TABLE public."AuditEntry" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."AuditEntry" DISABLE ROW LEVEL SECURITY;

ALTER TABLE public."Block" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."Block" DISABLE ROW LEVEL SECURITY;

ALTER TABLE public."BlockAssignment" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."BlockAssignment" DISABLE ROW LEVEL SECURITY;

ALTER TABLE public."PlotStatusHistory" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."PlotStatusHistory" DISABLE ROW LEVEL SECURITY;

ALTER TABLE public."PaymentAllocation" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."PaymentAllocation" DISABLE ROW LEVEL SECURITY;

-- 4. REVERT ROLE GRANTS
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE ALL ON TABLE
      public."Customer",
      public."Booking",
      public."Reservation",
      public."Plot",
      public."PaymentRecord",
      public."PaymentAllocation",
      public."ReceiptSubmission",
      public."CustomerDocument",
      public."SocietyDocument",
      public."CustomerStrike",
      public."ContentBlock",
      public."BlockAssignment",
      public."ReceiptNumberReservation",
      public."ManualReceipt",
      public."BookingRequest",
      public."Inquiry",
      public."ReceiptApprovalIdempotency",
      public."AdminUser",
      public."Block",
      public."AuditEntry",
      public."PlotStatusHistory"
    FROM app_user;
  END IF;
END $$;
