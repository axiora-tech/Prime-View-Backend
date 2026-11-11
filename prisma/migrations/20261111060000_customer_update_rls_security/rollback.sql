-- Rollback for 20261111060000_customer_update_rls_security

-- 1. Remove column protection trigger and function
DROP TRIGGER IF EXISTS trg_guard_customer_protected_fields ON public."Customer";
DROP FUNCTION IF EXISTS public.guard_customer_protected_fields();

-- 2. Drop role-separated UPDATE policies
DROP POLICY IF EXISTS "customer_update_super_admin_policy" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_self_policy" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_sub_admin_policy" ON public."Customer";

-- 3. Restore exact previous customer_update_scope policy from 20261103030000_master_security_rls_remediation
DROP POLICY IF EXISTS "customer_update_scope" ON public."Customer";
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

