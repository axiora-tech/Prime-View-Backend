-- Migration: 20261111060000_customer_update_rls_security
-- Description: Harden Customer UPDATE RLS policies with role separation and explicit
--              sub-admin permission gates, and attach a column-level trigger guarding
--              protected administrative, identity, and security fields.

-- 1. Defensively ensure RLS + FORCE RLS on public."Customer"
ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Customer" FORCE ROW LEVEL SECURITY;

-- 2. Drop existing and target UPDATE policies before recreating
DROP POLICY IF EXISTS "customer_update_scope" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_super_admin_policy" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_self_policy" ON public."Customer";
DROP POLICY IF EXISTS "customer_update_sub_admin_policy" ON public."Customer";

-- 3. Policy 1: Super Admin UPDATE policy
CREATE POLICY "customer_update_super_admin_policy" ON public."Customer"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- 4. Policy 2: Customer / Member self-update policy (own record only)
CREATE POLICY "customer_update_self_policy" ON public."Customer"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND id = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND id = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
  );

-- 5. Policy 3: Block-scoped authorized Sub-Admin UPDATE policy
-- Requires an explicit customer/booking/receipt permission AND block assignment via Booking or Reservation.
CREATE POLICY "customer_update_sub_admin_policy" ON public."Customer"
  AS PERMISSIVE
  FOR UPDATE
  TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    AND (
      NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      OR NULLIF(current_setting('app.can_book', true), '') = 'true'
      OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_view_customers') = 'true'
      OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
    )
    AND (
      id IN (
        SELECT b."customerId" FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
      OR id IN (
        SELECT r."customerId" FROM public."Reservation" r
        JOIN public."Plot" p ON p.id = r."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
    AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
    AND (
      NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      OR NULLIF(current_setting('app.can_book', true), '') = 'true'
      OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_view_customers') = 'true'
      OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
    )
    AND (
      id IN (
        SELECT b."customerId" FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
      OR id IN (
        SELECT r."customerId" FROM public."Reservation" r
        JOIN public."Plot" p ON p.id = r."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

-- 6. Column-level protection trigger on public."Customer"
-- Enforces strict column immutability for customers/members and permission-scoped
-- column updates for sub_admin when running as app_user or with an active app.current_role.
CREATE OR REPLACE FUNCTION public.guard_customer_protected_fields()
RETURNS TRIGGER AS $$
DECLARE
  v_role text;
  v_perms jsonb;
BEGIN
  IF current_user = 'app_user' OR NULLIF(current_setting('app.current_role', true), '') IS NOT NULL THEN
    v_role := NULLIF(current_setting('app.current_role', true), '');

    IF v_role = 'super_admin' THEN
      IF NEW.id IS DISTINCT FROM OLD.id THEN
        RAISE EXCEPTION 'Customer update rejected: id is immutable'
          USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF v_role = 'sub_admin' THEN
      IF NEW.id IS DISTINCT FROM OLD.id OR NEW."createdDate" IS DISTINCT FROM OLD."createdDate" THEN
        RAISE EXCEPTION 'Customer update rejected: sub_admin cannot alter id or createdDate'
          USING ERRCODE = '42501';
      END IF;

      v_perms := COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb;

      IF NEW."accountStatus" IS DISTINCT FROM OLD."accountStatus"
         AND (v_perms ->> 'can_view_customers') IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Privilege escalation rejected: sub_admin without can_view_customers cannot alter accountStatus'
          USING ERRCODE = '42501';
      END IF;

      IF NEW."strikeCount" IS DISTINCT FROM OLD."strikeCount"
         AND (v_perms ->> 'can_view_customers') IS DISTINCT FROM 'true'
         AND (v_perms ->> 'can_verify_receipts') IS DISTINCT FROM 'true' THEN
        RAISE EXCEPTION 'Privilege escalation rejected: sub_admin lacks permission to alter strikeCount'
          USING ERRCODE = '42501';
      END IF;

      IF (
        NEW."membershipNo" IS DISTINCT FROM OLD."membershipNo"
        OR NEW."registrationStatus" IS DISTINCT FROM OLD."registrationStatus"
        OR NEW."passwordHash" IS DISTINCT FROM OLD."passwordHash"
        OR NEW."credentialsPending" IS DISTINCT FROM OLD."credentialsPending"
        OR NEW."failedLoginAttempts" IS DISTINCT FROM OLD."failedLoginAttempts"
        OR NEW."lockedUntil" IS DISTINCT FROM OLD."lockedUntil"
      ) AND (
        NULLIF(current_setting('app.can_create_customer', true), '') IS DISTINCT FROM 'true'
        OR (v_perms ->> 'can_view_customers') IS DISTINCT FROM 'true'
      ) THEN
        RAISE EXCEPTION 'Privilege escalation rejected: sub_admin lacks customer management permissions for registration or credentials fields'
          USING ERRCODE = '42501';
      END IF;

      IF NEW."termsAccepted" IS DISTINCT FROM OLD."termsAccepted"
         OR NEW."termsAcceptedAt" IS DISTINCT FROM OLD."termsAcceptedAt"
         OR NEW."lastLogin" IS DISTINCT FROM OLD."lastLogin" THEN
        RAISE EXCEPTION 'Customer update rejected: sub_admin cannot alter terms acceptance or lastLogin'
          USING ERRCODE = '42501';
      END IF;

      RETURN NEW;
    ELSIF v_role IN ('customer', 'member') THEN
      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW."membershipNo" IS DISTINCT FROM OLD."membershipNo"
         OR NEW."registrationStatus" IS DISTINCT FROM OLD."registrationStatus"
         OR NEW."fullName" IS DISTINCT FROM OLD."fullName"
         OR NEW.cnic IS DISTINCT FROM OLD.cnic
         OR NEW."accountStatus" IS DISTINCT FROM OLD."accountStatus"
         OR NEW."strikeCount" IS DISTINCT FROM OLD."strikeCount"
         OR NEW."failedLoginAttempts" IS DISTINCT FROM OLD."failedLoginAttempts"
         OR NEW."lockedUntil" IS DISTINCT FROM OLD."lockedUntil"
         OR NEW."createdDate" IS DISTINCT FROM OLD."createdDate"
         OR NEW."lastLogin" IS DISTINCT FROM OLD."lastLogin" THEN
        RAISE EXCEPTION 'Privilege escalation rejected: customer cannot alter protected administrative or identity fields'
          USING ERRCODE = '42501';
      END IF;

      IF OLD."termsAccepted" = true AND NEW."termsAccepted" IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Customer update rejected: cannot revoke accepted terms'
          USING ERRCODE = '42501';
      END IF;

      IF OLD."credentialsPending" = false AND NEW."credentialsPending" = true THEN
        RAISE EXCEPTION 'Customer update rejected: cannot revert credentialsPending to true'
          USING ERRCODE = '42501';
      END IF;

      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'Customer update rejected: unauthorized role "%"', COALESCE(v_role, '')
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_customer_protected_fields ON public."Customer";
CREATE TRIGGER trg_guard_customer_protected_fields
  BEFORE UPDATE ON public."Customer"
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_customer_protected_fields();

