-- Rollback for 20261111050000_admin_user_update_rls_policy

-- 1. Remove trigger introduced by this migration
DROP TRIGGER IF EXISTS trg_guard_admin_user_escalation ON public."AdminUser";

-- 2. Restore original guard_admin_user_escalation() function from 20261020111500_guard_admin_user_escalation_ignore_avatar_phone
CREATE OR REPLACE FUNCTION guard_admin_user_escalation()
RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('app.current_role', true) IS DISTINCT FROM 'super_admin' THEN
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'Privilege escalation rejected: non-super-admin cannot alter role'
        USING ERRCODE = '42501';
    END IF;
    IF (COALESCE(NEW.permissions::jsonb, '{}'::jsonb) - 'avatarUrl' - 'phone') IS DISTINCT FROM 
       (COALESCE(OLD.permissions::jsonb, '{}'::jsonb) - 'avatarUrl' - 'phone') THEN
      RAISE EXCEPTION 'Privilege escalation rejected: non-super-admin cannot alter permissions'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Privilege escalation rejected: non-super-admin cannot alter status'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3. Drop new UPDATE policies introduced by this migration
DROP POLICY IF EXISTS admin_user_update_super_admin_policy ON public."AdminUser";
DROP POLICY IF EXISTS admin_user_update_sub_admin_self_policy ON public."AdminUser";

-- 4. Restore previous admin_user_update_scope policy from 20260923195500_p2_08_module_registry_d8_grants
DROP POLICY IF EXISTS admin_user_update_scope ON public."AdminUser";
CREATE POLICY admin_user_update_scope ON public."AdminUser"
  FOR UPDATE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR id = current_setting('app.current_admin_id', true)
    OR current_setting('app.current_role', true) = ''
  )
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR id = current_setting('app.current_admin_id', true)
    OR current_setting('app.current_role', true) = ''
  );
