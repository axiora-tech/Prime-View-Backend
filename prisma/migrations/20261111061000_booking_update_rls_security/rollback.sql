-- Rollback for 20261111061000_booking_update_rls_security

-- 1. Remove trigger and function introduced by this migration
DROP TRIGGER IF EXISTS trg_guard_booking_protected_fields ON public."Booking";
DROP FUNCTION IF EXISTS public.guard_booking_protected_fields();

-- 2. Drop hardened UPDATE policies
DROP POLICY IF EXISTS "booking_update_super_admin_policy" ON public."Booking";
DROP POLICY IF EXISTS "booking_update_sub_admin_policy" ON public."Booking";

-- 3. Restore previous booking_update_scope policy from pre_deploy_schema_state.sql
DROP POLICY IF EXISTS "booking_update_scope" ON public."Booking";
CREATE POLICY "booking_update_scope" ON public."Booking"
  FOR UPDATE
  USING (
    (current_setting('app.current_role'::text, true) = 'super_admin'::text)
    OR ("customerId" = current_setting('app.current_customer_id'::text, true))
    OR ("plotId" IN (
      SELECT "Plot".id FROM public."Plot"
      WHERE ("Plot"."blockId" IN (
        SELECT "BlockAssignment"."blockId" FROM public."BlockAssignment"
        WHERE ("BlockAssignment"."adminId" = current_setting('app.current_admin_id'::text, true))
      ))
    ))
  );

