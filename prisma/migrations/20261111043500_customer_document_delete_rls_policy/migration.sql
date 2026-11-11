-- ------------------------------------------------------------------------------
-- MIGRATION: 20261111043500_customer_document_delete_rls_policy
-- DESCRIPTION: Allow authorized deletion of CustomerDocument records:
--              1. super_admin can delete any customer document.
--              2. sub_admin with can_create_customer can delete documents within
--                 their assigned block scope.
--              3. customer/member can delete only their own applicant_photo document.
-- ------------------------------------------------------------------------------

ALTER TABLE public."CustomerDocument" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS customer_document_delete_policy ON public."CustomerDocument";

CREATE POLICY customer_document_delete_policy ON public."CustomerDocument"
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
        SELECT 1 FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
          AND (
            (public."CustomerDocument"."bookingId" IS NOT NULL AND b.id = public."CustomerDocument"."bookingId")
            OR (public."CustomerDocument"."bookingId" IS NULL AND b."customerId" = public."CustomerDocument"."customerId")
          )
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "type" = 'applicant_photo'
    )
  );
