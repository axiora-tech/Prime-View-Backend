-- ==============================================================================
-- Migration: 20261103030000_master_security_rls_remediation
-- Description: Master Row-Level Security, Database Privileges, and Role Hardening
-- Targets:
--   0. Guarantee app_user role exists and can be assumed by runtime connections
--   1. Drop obsolete and permissive policies (including all legacy empty-role policies on Customer)
--   2. Enforce Row-Level Security on Block, BlockAssignment, PlotStatusHistory, PaymentAllocation, Customer, CustomerDocument
--   3. AuditEntry Super-Admin Exclusive Access with System Append-Only Invariants
--   4. Block Administrative Scoping (Super Admin & Sub-admin only)
--   5. BlockAssignment Self-Scoped & Super Admin Management
--   6. PlotStatusHistory Sales History Permission Enforcement
--   7. PaymentAllocation Society-Wide Administrative Access & Member-Specific Scoping
--   8. Customer Society-Wide Admin Search, Customer Self-Access & System Sweep Invariants (No Empty Role Bypass)
--   9. CustomerDocument Administrative Block-Scoped Access & Customer Self-Access
--  10. Least Privilege Grants for app_user (Grant SELECT, INSERT, UPDATE, DELETE on mutable business tables)
--  11. Revoke Application Table Privileges from Client-Facing Roles (anon, authenticated, service_role, PUBLIC)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 0. GUARANTEE APPLICATION RUNTIME ROLE EXISTS & RESTRICT ROLE MEMBERSHIP
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  -- Verify or create app_user role ensuring NOLOGIN NOINHERIT attributes
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user NOLOGIN NOINHERIT;
  ELSE
    ALTER ROLE app_user NOLOGIN NOINHERIT;
  END IF;

  -- Exclusively grant membership to the backend connection role (postgres)
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'postgres') THEN
    GRANT app_user TO postgres;
  END IF;

  -- Explicitly revoke membership from Supabase client-facing roles if previously granted
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE app_user FROM authenticated;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
    REVOKE app_user FROM service_role;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE app_user FROM anon;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 1. DROP OBSOLETE & PERMISSIVE POLICIES
-- ------------------------------------------------------------------------------
DROP POLICY IF EXISTS "audit_entry_allow_all" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_select_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_insert_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "block_select_policy" ON public."Block";
DROP POLICY IF EXISTS "block_admin_mutation_policy" ON public."Block";
DROP POLICY IF EXISTS "block_assignment_select_policy" ON public."BlockAssignment";
DROP POLICY IF EXISTS "block_assignment_mutation_policy" ON public."BlockAssignment";
DROP POLICY IF EXISTS "plot_status_history_select_policy" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_insert_policy" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "payment_allocation_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_admin_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_member_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_admin_mutation_policy" ON public."PaymentAllocation";

-- Drop all legacy and unhardened Customer policies
DROP POLICY IF EXISTS "customer_block_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_select_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_insert_scope" ON public."Customer";

-- Drop legacy CustomerDocument policies
DROP POLICY IF EXISTS "customer_document_select_permissive" ON public."CustomerDocument";

-- ------------------------------------------------------------------------------
-- 2. ENABLE AND FORCE ROW-LEVEL SECURITY ON PROTECTED TABLES
-- ------------------------------------------------------------------------------
ALTER TABLE public."AuditEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AuditEntry" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."Block" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Block" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."BlockAssignment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."BlockAssignment" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."PlotStatusHistory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PlotStatusHistory" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."PaymentAllocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PaymentAllocation" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Customer" FORCE ROW LEVEL SECURITY;

ALTER TABLE public."CustomerDocument" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerDocument" FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 3. AUDITENTRY RLS POLICIES (SUPER ADMIN ONLY SELECT, APPEND-ONLY INSERT)
-- ------------------------------------------------------------------------------
-- SELECT: Super Admin only
CREATE POLICY "audit_entry_select_policy" ON public."AuditEntry"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- INSERT: Super Admin, Sub-admin, and System Sweep operations can write audit events
CREATE POLICY "audit_entry_insert_policy" ON public."AuditEntry"
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin', 'system_sweep')
  );

-- UPDATE / DELETE: Prohibited by absence of policies and trigger trg_audit_entry_immutable

-- ------------------------------------------------------------------------------
-- 4. BLOCK RLS POLICIES (ADMINISTRATIVE SCOPING: SUPER ADMIN & SUB-ADMIN ONLY)
-- ------------------------------------------------------------------------------
CREATE POLICY "block_select_policy" ON public."Block"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
  );

CREATE POLICY "block_admin_mutation_policy" ON public."Block"
  FOR ALL
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ------------------------------------------------------------------------------
-- 5. BLOCKASSIGNMENT RLS POLICIES (SUPER ADMIN FULL ACCESS, SUB-ADMIN SELF ACCESS)
-- ------------------------------------------------------------------------------
CREATE POLICY "block_assignment_select_policy" ON public."BlockAssignment"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND "adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  );

CREATE POLICY "block_assignment_mutation_policy" ON public."BlockAssignment"
  FOR ALL
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ------------------------------------------------------------------------------
-- 6. PLOTSTATUSHISTORY RLS POLICIES (SALES HISTORY PERMISSION ENFORCED)
-- ------------------------------------------------------------------------------
CREATE POLICY "plot_status_history_select_policy" ON public."PlotStatusHistory"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.can_view_sales_history', true), '') = 'true'
    )
  );

CREATE POLICY "plot_status_history_insert_policy" ON public."PlotStatusHistory"
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin', 'system_sweep')
  );

-- ------------------------------------------------------------------------------
-- 7. PAYMENTALLOCATION RLS POLICIES (SOCIETY-WIDE ADMIN ACCESS, MEMBER RESTRICTED)
-- ------------------------------------------------------------------------------
CREATE POLICY "payment_allocation_admin_select_policy" ON public."PaymentAllocation"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
  );

CREATE POLICY "payment_allocation_member_select_policy" ON public."PaymentAllocation"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND EXISTS (
      SELECT 1 FROM public."ReceiptSubmission" r
      WHERE r.id = public."PaymentAllocation"."receiptId"
        AND r."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
        AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
  );

CREATE POLICY "payment_allocation_admin_mutation_policy" ON public."PaymentAllocation"
  FOR ALL
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
  );

-- ------------------------------------------------------------------------------
-- 8. CUSTOMER RLS POLICIES (NO EMPTY ROLE; STRICT ROLE/OWNERSHIP/SYSTEM-SWEEP ENFORCEMENT)
-- ------------------------------------------------------------------------------
-- SELECT: Society-wide admin discovery; Customer self-access only; Explicit system sweep
CREATE POLICY "customer_select_scope" ON public."Customer"
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND id = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
    OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
  );

-- INSERT: Super Admin, authorized Sub-admin, or System Sweep
CREATE POLICY "customer_insert_scope" ON public."Customer"
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND (
        NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
        OR NULLIF(current_setting('app.can_book', true), '') = 'true'
      )
    )
    OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
  );

-- UPDATE: Super Admin, Customer self-update, assigned-block Sub-admin, or System Sweep
CREATE POLICY "customer_update_scope" ON public."Customer"
  FOR UPDATE
  TO app_user
  USING (
    -- Super Admin can update any customer record
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    -- Customer can only update their own record
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND id = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
    -- Sub-admin can ONLY update customers associated with plots in their assigned blocks
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND (
        id IN (
          SELECT b."customerId" FROM public."Booking" b
          JOIN public."Plot" p ON p.id = b."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
        OR id IN (
          SELECT r."customerId" FROM public."Reservation" r
          JOIN public."Plot" p ON p.id = r."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
      )
    )
    -- Explicit system sweep daemon
    OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND id = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND (
        id IN (
          SELECT b."customerId" FROM public."Booking" b
          JOIN public."Plot" p ON p.id = b."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
        OR id IN (
          SELECT r."customerId" FROM public."Reservation" r
          JOIN public."Plot" p ON p.id = r."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
      )
    )
    OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
  );

-- ------------------------------------------------------------------------------
-- 9. CUSTOMERDOCUMENT RLS POLICIES (ADMIN BLOCK-SCOPED ACCESS & CUSTOMER ACCESS)
-- ------------------------------------------------------------------------------
CREATE POLICY "customer_document_select_permissive" ON public."CustomerDocument"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND EXISTS (
        SELECT 1 FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b."customerId" = public."CustomerDocument"."customerId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
    OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
  );

-- ------------------------------------------------------------------------------
-- 10. DATABASE PRIVILEGES FOR APP_USER ROLE
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    -- Grant usage on schemas and sequences
    GRANT USAGE ON SCHEMA public TO app_user;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;

    -- Grant operational DML privileges on mutable application tables
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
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
      public."ReceiptApprovalIdempotency"
    TO app_user;

    -- Grant SELECT, INSERT, UPDATE on configuration tables (DELETE restricted)
    GRANT SELECT, INSERT, UPDATE ON TABLE
      public."AdminUser",
      public."Block"
    TO app_user;

    -- Grant SELECT, INSERT on append-only history tables (UPDATE/DELETE strictly revoked)
    GRANT SELECT, INSERT ON TABLE
      public."AuditEntry",
      public."PlotStatusHistory"
    TO app_user;

    -- Revoke destructive privileges on audit & ledger tables
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE
      public."AuditEntry",
      public."PlotStatusHistory",
      public."AuditCorrectionLedger"
    FROM app_user;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 11. REVOKE APPLICATION TABLE PRIVILEGES FROM CLIENT-FACING ROLES & PUBLIC
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  -- Revoke all table privileges from client-facing roles if they exist
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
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
    FROM anon;
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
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
    FROM authenticated;
  END IF;

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN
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
    FROM service_role;
  END IF;

  -- Revoke from implicit PUBLIC pseudo-role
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
  FROM PUBLIC;
END $$;
