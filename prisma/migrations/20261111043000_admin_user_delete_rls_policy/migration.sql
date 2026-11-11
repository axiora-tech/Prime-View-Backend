-- ------------------------------------------------------------------------------
-- MIGRATION: 20261111043000_admin_user_delete_rls_policy
-- DESCRIPTION: Grant DELETE privilege and allow super_admin to delete sub-admin accounts.
-- RESTRICTION: Enforces role = 'sub_admin' and id <> current_admin_id to prevent
--              deleting super-admin accounts or self-deletion.
-- ------------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT DELETE ON TABLE public."AdminUser" TO app_user;
  END IF;
END $$;

DROP POLICY IF EXISTS admin_user_delete_policy ON public."AdminUser";

CREATE POLICY admin_user_delete_policy ON public."AdminUser"
  AS PERMISSIVE
  FOR DELETE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    AND role = 'sub_admin'
    AND id <> NULLIF(current_setting('app.current_admin_id', true), '')
  );

