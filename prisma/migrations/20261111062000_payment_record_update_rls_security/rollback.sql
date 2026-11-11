-- Rollback for 20261111062000_payment_record_update_rls_security

-- 1. Remove complementary role-guard trigger and function (leaves trg_payment_record_update_guard untouched)
DROP TRIGGER IF EXISTS trg_guard_payment_record_role ON public."PaymentRecord";
DROP FUNCTION IF EXISTS public.guard_payment_record_role();

-- 2. Drop granular policies introduced by this migration
DROP POLICY IF EXISTS "payment_record_select_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_insert_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_update_super_admin_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_update_sub_admin_policy" ON public."PaymentRecord";
DROP POLICY IF EXISTS "payment_record_delete_policy" ON public."PaymentRecord";

-- 3. Restore exact previous payment_record_scope policy from pre_deploy_schema_state.sql
DROP POLICY IF EXISTS "payment_record_scope" ON public."PaymentRecord";
CREATE POLICY "payment_record_scope" ON public."PaymentRecord"
  USING (
    (current_setting('app.current_role'::text, true) = 'super_admin'::text)
    OR ("bookingId" IN (
      SELECT "Booking".id FROM public."Booking"
      WHERE ("Booking"."customerId" = current_setting('app.current_customer_id'::text, true))
    ))
    OR ("bookingId" IN (
      SELECT "Booking".id FROM public."Booking"
      WHERE ("Booking"."plotId" IN (
        SELECT "Plot".id FROM public."Plot"
        WHERE ("Plot"."blockId" IN (
          SELECT "BlockAssignment"."blockId" FROM public."BlockAssignment"
          WHERE ("BlockAssignment"."adminId" = current_setting('app.current_admin_id'::text, true))
        ))
      ))
    ))
  );

