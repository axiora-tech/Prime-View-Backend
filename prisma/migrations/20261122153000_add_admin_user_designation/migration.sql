-- ------------------------------------------------------------------------------
-- MIGRATION: 20261122153000_add_admin_user_designation
-- DESCRIPTION: Add designation column to AdminUser model and backfill Super Admin
-- ------------------------------------------------------------------------------

-- 1. Add designation column to AdminUser if it does not already exist
ALTER TABLE public."AdminUser"
  ADD COLUMN IF NOT EXISTS "designation" TEXT;

-- 2. Backfill Super Admin designation to 'General Secretary'
UPDATE public."AdminUser"
SET "designation" = 'General Secretary'
WHERE "role" = 'super_admin' AND ("designation" IS NULL OR "designation" = '');
