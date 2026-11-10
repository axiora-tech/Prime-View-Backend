-- ------------------------------------------------------------------------------
-- MIGRATION: 20261111031000_admin_user_insert_rls_policy
-- DESCRIPTION: Enable AdminUser INSERT policy for app_user under super_admin context
-- RESTRICTION: Enforces role = 'sub_admin' to prevent super_admin creation via app_user
-- ------------------------------------------------------------------------------

DROP POLICY IF EXISTS admin_user_insert_policy ON public."AdminUser";

CREATE POLICY admin_user_insert_policy ON public."AdminUser"
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    AND role = 'sub_admin'
  );

