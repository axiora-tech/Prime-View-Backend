-- ------------------------------------------------------------------------------
-- ROLLBACK: 20261111043000_admin_user_delete_rls_policy
-- ------------------------------------------------------------------------------

DROP POLICY IF EXISTS admin_user_delete_policy ON public."AdminUser";

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE DELETE ON TABLE public."AdminUser" FROM app_user;
  END IF;
END $$;

