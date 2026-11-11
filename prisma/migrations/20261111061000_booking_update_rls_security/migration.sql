-- Migration: 20261111061000_booking_update_rls_security
-- Description: Enable & force RLS on public."Booking", replace permissive customer-writable
--              booking_update_scope with strict super_admin and block-scoped authorized sub_admin
--              UPDATE policies (with matching USING and WITH CHECK), and attach a BEFORE UPDATE
--              column-protection trigger.

-- 1. Enable and force Row-Level Security on public."Booking"
ALTER TABLE public."Booking" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Booking" FORCE ROW LEVEL SECURITY;

-- 2. Bootstrap baseline SELECT / INSERT / DELETE policies ONLY if absent (e.g. fresh local DB);
--    existing production policies are left untouched.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'Booking' AND policyname = 'booking_select_scope'
  ) THEN
    CREATE POLICY "booking_select_scope" ON public."Booking"
      FOR SELECT
      USING (
        (current_setting('app.current_role', true) = ANY (ARRAY['super_admin'::text, 'system_sweep'::text]))
        OR ("customerId" = current_setting('app.current_customer_id', true))
        OR ("plotId" IN (
          SELECT "Plot".id FROM public."Plot"
          WHERE ("Plot"."blockId" IN (
            SELECT "BlockAssignment"."blockId" FROM public."BlockAssignment"
            WHERE ("BlockAssignment"."adminId" = current_setting('app.current_admin_id', true))
          ))
        ))
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'Booking' AND policyname = 'booking_insert_scope'
  ) THEN
    CREATE POLICY "booking_insert_scope" ON public."Booking"
      FOR INSERT
      WITH CHECK (
        (current_setting('app.current_role', true) = 'super_admin'::text)
        OR (current_setting('app.can_book', true) = 'true'::text)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'Booking' AND policyname = 'booking_delete_scope'
  ) THEN
    CREATE POLICY "booking_delete_scope" ON public."Booking"
      FOR DELETE
      USING (
        (current_setting('app.current_role', true) = 'super_admin'::text)
        OR ("customerId" = current_setting('app.current_customer_id', true))
        OR ("plotId" IN (
          SELECT "Plot".id FROM public."Plot"
          WHERE ("Plot"."blockId" IN (
            SELECT "BlockAssignment"."blockId" FROM public."BlockAssignment"
            WHERE ("BlockAssignment"."adminId" = current_setting('app.current_admin_id', true))
          ))
        ))
      );
  END IF;
END $$;

-- 3. Drop insecure booking_update_scope and any target UPDATE policies
DROP POLICY IF EXISTS "booking_update_scope" ON public."Booking";
DROP POLICY IF EXISTS "booking_update_super_admin_policy" ON public."Booking";
DROP POLICY IF EXISTS "booking_update_sub_admin_policy" ON public."Booking";

-- 4. Policy 1: Super Admin UPDATE policy
CREATE POLICY "booking_update_super_admin_policy" ON public."Booking"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- 5. Policy 2: Block-scoped authorized Sub-Admin UPDATE policy (denies customers/members completely)
CREATE POLICY "booking_update_sub_admin_policy" ON public."Booking"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    AND (
      NULLIF(current_setting('app.can_book', true), '') = 'true'
      OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
    )
    AND "plotId" IN (
      SELECT p.id FROM public."Plot" p
      JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
      WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    AND (
      NULLIF(current_setting('app.can_book', true), '') = 'true'
      OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
    )
    AND "plotId" IN (
      SELECT p.id FROM public."Plot" p
      JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
      WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  );

-- 6. Column-level and role defense-in-depth trigger on public."Booking"
CREATE OR REPLACE FUNCTION public.guard_booking_protected_fields()
RETURNS TRIGGER AS $$
DECLARE
  v_role text;
  v_perms jsonb;
BEGIN
  IF current_user = 'app_user' OR NULLIF(current_setting('app.current_role', true), '') IS NOT NULL THEN
    v_role := NULLIF(current_setting('app.current_role', true), '');

    IF v_role = 'super_admin' THEN
      IF NEW.id IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION 'Booking update rejected: id is immutable'
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF v_role = 'sub_admin' THEN
      v_perms := COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb;

      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW."plotId" IS DISTINCT FROM OLD."plotId"
         OR NEW."bookingDate" IS DISTINCT FROM OLD."bookingDate"
         OR NEW."createdByAdminId" IS DISTINCT FROM OLD."createdByAdminId" THEN
        RAISE EXCEPTION 'Booking update rejected: sub_admin cannot alter immutable booking identifiers or plot assignment'
          USING ERRCODE = '42501';
      END IF;

      -- Only sub_admin completing registration/merge with customer management permissions may re-link customerId
      IF NEW."customerId" IS DISTINCT FROM OLD."customerId" AND (
        NULLIF(current_setting('app.can_create_customer', true), '') IS DISTINCT FROM 'true'
        OR (v_perms ->> 'can_view_customers') IS DISTINCT FROM 'true'
      ) THEN
        RAISE EXCEPTION 'Booking update rejected: sub_admin without customer management permission cannot reassign customerId'
          USING ERRCODE = '42501';
      END IF;

      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'Booking update rejected: unauthorized role "%"', COALESCE(v_role, '')
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_booking_protected_fields ON public."Booking";
CREATE TRIGGER trg_guard_booking_protected_fields
  BEFORE UPDATE ON public."Booking"
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_booking_protected_fields();

