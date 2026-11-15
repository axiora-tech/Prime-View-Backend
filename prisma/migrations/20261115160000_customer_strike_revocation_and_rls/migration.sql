-- ------------------------------------------------------------------------------
-- MIGRATION: 20261115160000_customer_strike_revocation_and_rls
-- DESCRIPTION: Non-destructive addition of revocation tracking columns,
--              performance index, immutability trigger, and RLS UPDATE policy
--              for CustomerStrike.
-- ------------------------------------------------------------------------------

-- 1. Add revocation tracking columns
ALTER TABLE public."CustomerStrike"
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "revokedAt" TIMESTAMP WITHOUT TIME ZONE,
  ADD COLUMN IF NOT EXISTS "revokedBy" TEXT,
  ADD COLUMN IF NOT EXISTS "revokedById" TEXT,
  ADD COLUMN IF NOT EXISTS "revokedByName" TEXT,
  ADD COLUMN IF NOT EXISTS "revokedReason" TEXT;

-- 2. Add composite index for active strike count aggregation
CREATE INDEX IF NOT EXISTS "idx_customer_strike_customer_status"
  ON public."CustomerStrike" ("customerId", "status");

-- 3. Add immutability and state transition trigger
DROP TRIGGER IF EXISTS trg_strike_immutable ON public."CustomerStrike";

CREATE OR REPLACE FUNCTION public.trg_customer_strike_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  -- 1. Prevent altering core historical issuance fields
  IF NEW."id" <> OLD."id" OR
     NEW."customerId" <> OLD."customerId" OR
     NEW."reason" <> OLD."reason" OR
     NEW."assignedBy" <> OLD."assignedBy" OR
     NEW."assignedAt" <> OLD."assignedAt" OR
     (NEW."receiptId" IS DISTINCT FROM OLD."receiptId") THEN
    RAISE EXCEPTION 'CustomerStrike historical issuance fields are immutable'
      USING ERRCODE = '23514';
  END IF;

  -- 2. Once revoked, a strike is fully immutable (cannot change status, reason, admin, or timestamp)
  IF OLD."status" = 'revoked' THEN
    RAISE EXCEPTION 'Revoked strikes are immutable and cannot be modified or reinstated'
      USING ERRCODE = '23514';
  END IF;

  -- 3. Require valid active-to-revoked transition when updating revocation metadata
  IF OLD."status" = 'active' AND NEW."status" = 'active' THEN
    IF NEW."revokedAt" IS NOT NULL OR
       NEW."revokedBy" IS NOT NULL OR
       NEW."revokedById" IS NOT NULL OR
       NEW."revokedByName" IS NOT NULL OR
       NEW."revokedReason" IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot set revocation metadata without revoking the strike'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- 4. Status must be either active or revoked
  IF NEW."status" NOT IN ('active', 'revoked') THEN
    RAISE EXCEPTION 'Invalid strike status: %', NEW."status"
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_customer_strike_immutability ON public."CustomerStrike";
CREATE TRIGGER trg_customer_strike_immutability
  BEFORE UPDATE ON public."CustomerStrike"
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_customer_strike_immutability();

-- 4. Add RLS UPDATE policy with USING and WITH CHECK
DROP POLICY IF EXISTS customer_strike_update_policy ON public."CustomerStrike";
CREATE POLICY customer_strike_update_policy ON public."CustomerStrike"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_view_customers') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
      )
      AND (
        EXISTS (
          SELECT 1 FROM public."Booking" b
          JOIN public."Plot" p ON p.id = b."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE b."customerId" = public."CustomerStrike"."customerId"
            AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public."Reservation" r
          JOIN public."Plot" p ON p.id = r."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE r."customerId" = public."CustomerStrike"."customerId"
            AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_view_customers') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
      )
      AND (
        EXISTS (
          SELECT 1 FROM public."Booking" b
          JOIN public."Plot" p ON p.id = b."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE b."customerId" = public."CustomerStrike"."customerId"
            AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
        OR EXISTS (
          SELECT 1 FROM public."Reservation" r
          JOIN public."Plot" p ON p.id = r."plotId"
          JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
          WHERE r."customerId" = public."CustomerStrike"."customerId"
            AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
        )
      )
    )
  );
