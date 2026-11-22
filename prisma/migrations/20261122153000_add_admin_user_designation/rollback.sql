-- ------------------------------------------------------------------------------
-- ROLLBACK: 20261122153000_add_admin_user_designation
-- DESCRIPTION: Drops the designation column from AdminUser
-- ------------------------------------------------------------------------------

ALTER TABLE public."AdminUser"
  DROP COLUMN IF EXISTS "designation";
