-- Migration: 20261111050000_admin_user_update_rls_policy
-- Description: Fix AdminUser UPDATE RLS security by separating super_admin and sub_admin update scopes,
--              eliminating empty-role access, enforcing strict super_admin management boundaries,
--              and attaching the column-level privilege escalation trigger.

-- 1. Drop existing update policies
DROP POLICY IF EXISTS admin_user_update_scope ON public."AdminUser";
DROP POLICY IF EXISTS admin_user_update_super_admin_policy ON public."AdminUser";
DROP POLICY IF EXISTS admin_user_update_sub_admin_self_policy ON public."AdminUser";

-- 2. Policy 1: Super-admin UPDATE policy
-- Consistent with application rules (updateSubAdmin / resetAdminPassword / updateProfile / changeOwnPassword):
-- Allows super_admin to update:
--   (a) sub_admin accounts (preserving role = 'sub_admin' and id <> current_admin_id)
--   (b) their own super_admin account (preserving id = current_admin_id and role = 'super_admin')
-- Prevents modifying other super_admin accounts, promoting sub_admins to super_admin, or demoting self.
CREATE POLICY admin_user_update_super_admin_policy ON public."AdminUser"
  FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    AND (
      (role = 'sub_admin' AND id <> NULLIF(current_setting('app.current_admin_id', true), ''))
      OR (id = NULLIF(current_setting('app.current_admin_id', true), '') AND role = 'super_admin')
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    AND (
      (role = 'sub_admin' AND id <> NULLIF(current_setting('app.current_admin_id', true), ''))
      OR (id = NULLIF(current_setting('app.current_admin_id', true), '') AND role = 'super_admin')
    )
  );

-- 3. Policy 2: Sub-admin self-update policy
-- Allows sub_admin to update ONLY their own record, strictly enforcing role = 'sub_admin' in both USING and WITH CHECK.
CREATE POLICY admin_user_update_sub_admin_self_policy ON public."AdminUser"
  FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND id = NULLIF(current_setting('app.current_admin_id', true), '')
    AND role = 'sub_admin'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND id = NULLIF(current_setting('app.current_admin_id', true), '')
    AND role = 'sub_admin'
  );

-- 4. Update guard_admin_user_escalation() function so empty string and NULL roles are normalized safely
CREATE OR REPLACE FUNCTION guard_admin_user_escalation()
RETURNS TRIGGER AS $$
BEGIN
  IF NULLIF(current_setting('app.current_role', true), '') IS DISTINCT FROM 'super_admin' THEN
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

-- 5. Attach the column-level privilege escalation trigger to public."AdminUser"
DROP TRIGGER IF EXISTS trg_guard_admin_user_escalation ON public."AdminUser";
CREATE TRIGGER trg_guard_admin_user_escalation
  BEFORE UPDATE ON public."AdminUser"
  FOR EACH ROW
  EXECUTE FUNCTION guard_admin_user_escalation();
