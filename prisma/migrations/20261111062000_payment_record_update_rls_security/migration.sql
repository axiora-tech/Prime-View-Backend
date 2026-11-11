-- Migration: 20261111062000_payment_record_update_rls_security
-- Description: Enable & force RLS on public."PaymentRecord", split legacy FOR ALL policy
--              payment_record_scope into granular SELECT/INSERT/UPDATE/DELETE policies so
--              customers/members cannot INSERT, UPDATE, or DELETE payment records, require
--              can_verify_receipts + block assignment for sub_admin UPDATE, and attach
--              complementary BEFORE UPDATE role/field guard trigger trg_guard_payment_record_role.

-- 1. Enable and force Row-Level Security on public."PaymentRecord"
ALTER TABLE public."PaymentRecord" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PaymentRecord" FORCE ROW LEVEL SECURITY;

-- 2. Drop legacy FOR ALL policy and any target policies
DROP POLICY IF EXISTS "payment_record_scope" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_select_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_insert_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_update_super_admin_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_update_sub_admin_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_delete_policy" ON public."PaymentRecord";

-- 3. SELECT policy: super_admin, system_sweep, block-scoped sub_admin, own-booking customer/member
CREATE POLICY "payment_record_select_policy" ON public."PaymentRecord"
  AS PERMISSIVE
  FOR SELECT
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "bookingId" IN (
        SELECT b.id FROM public."Booking" b
        WHERE b."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "bookingId" IN (
        SELECT b.id FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

-- 4. INSERT policy: super_admin or block-scoped authorized sub_admin (denies customers/members)
CREATE POLICY "payment_record_insert_policy" ON public."PaymentRecord"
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
      AND "bookingId" IN (
        SELECT b.id FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

-- 5. UPDATE Policy 1: Super Admin UPDATE policy
CREATE POLICY "payment_record_update_super_admin_policy" ON public."PaymentRecord"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- 6. UPDATE Policy 2: Block-scoped Sub-Admin with can_verify_receipts ONLY
-- Completely denies customers, members, system_sweep, missing/empty roles, and unprivileged or cross-block sub-admins.
CREATE POLICY "payment_record_update_sub_admin_policy" ON public."PaymentRecord"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
    AND "bookingId" IN (
      SELECT b.id FROM public."Booking" b
      JOIN public."Plot" p ON p.id = b."plotId"
      JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
      WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
    AND "bookingId" IN (
      SELECT b.id FROM public."Booking" b
      JOIN public."Plot" p ON p.id = b."plotId"
      JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
      WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  );

-- 7. DELETE policy: super_admin or block-scoped sub_admin with booking/customer permissions (denies customers/members)
-- Note: trg_payment_record_delete_guard still enforces paid records can never be deleted.
CREATE POLICY "payment_record_delete_policy" ON public."PaymentRecord"
  AS PERMISSIVE
  FOR DELETE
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
      AND "bookingId" IN (
        SELECT b.id FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

-- 8. Complementary role and immutable-field trigger (runs alphabetically BEFORE trg_payment_record_update_guard)
CREATE OR REPLACE FUNCTION public.guard_payment_record_role()
RETURNS TRIGGER AS $$
DECLARE
  v_role text;
  v_perms jsonb;
BEGIN
  IF current_user = 'app_user' OR NULLIF(current_setting('app.current_role', true), '') IS NOT NULL THEN
    v_role := NULLIF(current_setting('app.current_role', true), '');

    IF v_role = 'super_admin' THEN
      IF NEW.id IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION 'PaymentRecord update rejected: id is immutable'
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF v_role = 'sub_admin' THEN
      v_perms := COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb;
      IF (v_perms ->> 'can_verify_receipts') IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Privilege escalation rejected: sub_admin without can_verify_receipts cannot update PaymentRecord'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW."bookingId" IS DISTINCT FROM OLD."bookingId"
         OR NEW."feeType" IS DISTINCT FROM OLD."feeType"
         OR NEW."installmentNumber" IS DISTINCT FROM OLD."installmentNumber"
         OR NEW.amount IS DISTINCT FROM OLD.amount
         OR NEW."dueDate" IS DISTINCT FROM OLD."dueDate" THEN
        RAISE EXCEPTION 'PaymentRecord update rejected: sub_admin cannot alter payment obligation terms or booking link'
          USING ERRCODE = '42501';
      END IF;

      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'PaymentRecord update rejected: unauthorized role "%"', COALESCE(v_role, '')
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_payment_record_role ON public."PaymentRecord";
CREATE TRIGGER trg_guard_payment_record_role
  BEFORE UPDATE ON public."PaymentRecord"
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_payment_record_role();

