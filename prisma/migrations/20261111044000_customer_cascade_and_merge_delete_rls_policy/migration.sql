-- ------------------------------------------------------------------------------
-- MIGRATION: 20261111044000_customer_cascade_and_merge_delete_rls_policy
-- DESCRIPTION: Enable safe SELECT and DELETE RLS policies for Customer and
--              associated cascade tables:
--              1. Ensure RLS is idempotently enabled on Customer, AdminUser,
--                 ReceiptSubmission, SocietyDocument, and CustomerStrike.
--              2. Customer: super_admin can delete any customer; sub_admin with
--                 can_create_customer and an assigned block can delete unbooked
--                 minimal customer records during merge.
--              3. ReceiptSubmission: super_admin can delete during administrative
--                 customer removal (SELECT policy already exists in baseline).
--              4. SocietyDocument: minimum scoped SELECT policy (super_admin,
--                 block-assigned sub_admin, own member documents) + super_admin
--                 DELETE policy so DELETE ... WHERE succeeds under RLS.
--              5. CustomerStrike: minimum scoped SELECT policy (super_admin,
--                 block-assigned sub_admin) + super_admin DELETE policy so
--                 DELETE ... WHERE succeeds under RLS.
-- ------------------------------------------------------------------------------

-- 0. Idempotent RLS enablement for clean databases (already enabled on production)
ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AdminUser" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ReceiptSubmission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SocietyDocument" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerStrike" ENABLE ROW LEVEL SECURITY;

-- Helper: bypasses Booking RLS strictly to check whether a customer has any
-- booking across any block so sub_admin cross-block deletes fail with 0 rows
-- at RLS rather than leaking into trg_customer_purge_protection (23001).
CREATE OR REPLACE FUNCTION public.customer_has_any_booking(p_customer_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."Booking" b
    WHERE b."customerId" = p_customer_id
  );
$$;

REVOKE ALL ON FUNCTION public.customer_has_any_booking(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_has_any_booking(TEXT) TO app_user;

-- 1. Customer DELETE
DROP POLICY IF EXISTS customer_delete_policy ON public."Customer";
CREATE POLICY customer_delete_policy ON public."Customer"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public."BlockAssignment" ba
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
      AND NOT public.customer_has_any_booking(public."Customer".id)
    )
  );

-- 2. ReceiptSubmission DELETE (SELECT policy receipt_submission_select_scope already exists)
DROP POLICY IF EXISTS receipt_submission_delete_policy ON public."ReceiptSubmission";
CREATE POLICY receipt_submission_delete_policy ON public."ReceiptSubmission"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- 3. SocietyDocument SELECT + DELETE
DROP POLICY IF EXISTS society_document_select_policy ON public."SocietyDocument";
CREATE POLICY society_document_select_policy ON public."SocietyDocument"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."SocietyDocument"."bookingId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

DROP POLICY IF EXISTS society_document_delete_policy ON public."SocietyDocument";
CREATE POLICY society_document_delete_policy ON public."SocietyDocument"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- 4. CustomerStrike SELECT + DELETE
DROP POLICY IF EXISTS customer_strike_select_policy ON public."CustomerStrike";
CREATE POLICY customer_strike_select_policy ON public."CustomerStrike"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b."customerId" = public."CustomerStrike"."customerId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

DROP POLICY IF EXISTS customer_strike_delete_policy ON public."CustomerStrike";
CREATE POLICY customer_strike_delete_policy ON public."CustomerStrike"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );
