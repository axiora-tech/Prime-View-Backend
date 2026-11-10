-- ------------------------------------------------------------------------------
-- MIGRATION: 20261111033500_customer_document_member_photo_rls
-- DESCRIPTION: Allow authenticated customer/member sessions to insert and update
--              their own applicant_photo records in CustomerDocument.
-- ------------------------------------------------------------------------------

-- 1. Permissive INSERT for Member's Own Applicant Photo
DROP POLICY IF EXISTS "customer_document_member_insert_policy" ON public."CustomerDocument";
CREATE POLICY "customer_document_member_insert_policy" ON public."CustomerDocument"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND "type" = 'applicant_photo'
  );

-- 2. Permissive UPDATE for Member's Own Applicant Photo
DROP POLICY IF EXISTS "customer_document_update_policy" ON public."CustomerDocument";
CREATE POLICY "customer_document_update_policy" ON public."CustomerDocument"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND "type" = 'applicant_photo'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND "type" = 'applicant_photo'
  );
