-- ============================================================================
-- MIGRATION: 20261111130000_complete_rls_and_cms_restoration
-- PURPOSE:
--   Complete RLS restoration & least-privilege policy hardening across tables
--   that lacked migration-managed RLS/policies or had broken/missing policies:
--   1. "Plot": Enable/force RLS in migrations; add SELECT (including member
--      bookings), INSERT (super_admin), UPDATE (scoped by block & permission +
--      WITH CHECK), and DELETE (super_admin).
--   2. "Reservation": Enable/force RLS in migrations; add SELECT (including
--      member own reservations), INSERT (can_reserve + block scope), UPDATE
--      (scoped with WITH CHECK), and DELETE (super_admin).
--   3. "ContentBlock": Enable/force RLS; add missing SELECT & UPDATE policies;
--      fix JSONB `? 'can_edit_content'` key-existence bypass to check
--      `->> 'can_edit_content' = 'true'`.
--   4. "CustomerDocument": Restore UPDATE policy for super_admin & authorized
--      sub_admin (needed by upsert/update during registration & profile edit)
--      while preserving applicant_photo-only restriction & member self-service.
--   5. "BookingRequest": Scope to app_user with NULLIF checks, block check on
--      INSERT, and allow pending owner SELECT for cancelRequest.
--   6. "AdminUser", "BlockAssignment", "Customer": Force RLS on AdminUser,
--      remove '' role bypass on AdminUser SELECT, add tightly guarded
--      system_auth access for internal login/JWT/throttler lookups and updates.
--   7. "Inquiry": Force RLS; scope SELECT/DELETE to super_admin and INSERT to
--      app_user public_anon / authenticated callers.
-- ============================================================================

-- ── 1. PLOT ─────────────────────────────────────────────────────────────────
REVOKE ALL ON TABLE public."Plot" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."Plot" TO app_user;

ALTER TABLE public."Plot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Plot" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "plot_block_scope" ON public."Plot";
DROP POLICY IF EXISTS "plot_insert_scope" ON public."Plot";
DROP POLICY IF EXISTS "plot_update_scope" ON public."Plot";
DROP POLICY IF EXISTS "plot_select_policy" ON public."Plot";
DROP POLICY IF EXISTS "plot_insert_policy" ON public."Plot";
DROP POLICY IF EXISTS "plot_update_policy" ON public."Plot";
DROP POLICY IF EXISTS "plot_delete_policy" ON public."Plot";

-- SECURITY DEFINER helper prevents Plot <-> Booking mutual RLS recursion (42P17)
CREATE OR REPLACE FUNCTION public.customer_has_booking_for_plot(
  p_plot_id text,
  p_customer_id text
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN NULLIF(p_plot_id, '') IS NULL OR NULLIF(p_customer_id, '') IS NULL THEN false
    ELSE EXISTS (
      SELECT 1
      FROM public."Booking" b
      WHERE b."plotId" = p_plot_id
        AND b."customerId" = p_customer_id
    )
  END;
$$;

REVOKE ALL ON FUNCTION public.customer_has_booking_for_plot(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.customer_has_booking_for_plot(text, text) TO app_user;

CREATE POLICY "plot_select_policy" ON public."Plot"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public."BlockAssignment" ba
        WHERE ba."blockId" = "Plot"."blockId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND (
        "currentOwnerId" = NULLIF(current_setting('app.current_customer_id', true), '')
        OR public.customer_has_booking_for_plot(
          "Plot".id,
          NULLIF(current_setting('app.current_customer_id', true), '')
        )
      )
    )
  );

CREATE POLICY "plot_insert_policy" ON public."Plot"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

CREATE POLICY "plot_update_policy" ON public."Plot"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_reserve', true), '') = 'true'
        OR NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_edit_plots') = 'true'
      )
      AND EXISTS (
        SELECT 1 FROM public."BlockAssignment" ba
        WHERE ba."blockId" = "Plot"."blockId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_reserve', true), '') = 'true'
        OR NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
        OR (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_edit_plots') = 'true'
      )
      AND EXISTS (
        SELECT 1 FROM public."BlockAssignment" ba
        WHERE ba."blockId" = "Plot"."blockId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "plot_delete_policy" ON public."Plot"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ── 2. RESERVATION ──────────────────────────────────────────────────────────
REVOKE ALL ON TABLE public."Reservation" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."Reservation" TO app_user;

ALTER TABLE public."Reservation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Reservation" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "reservation_select_scope" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_insert_scope" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_update_scope" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_delete_scope" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_select_policy" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_insert_policy" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_update_policy" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_delete_policy" ON public."Reservation";

CREATE POLICY "reservation_select_policy" ON public."Reservation"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = "Reservation"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    )
  );

CREATE POLICY "reservation_insert_policy" ON public."Reservation"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND NULLIF(current_setting('app.can_reserve', true), '') = 'true'
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = "Reservation"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "reservation_update_policy" ON public."Reservation"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_reserve', true), '') = 'true'
        OR NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = "Reservation"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (
        NULLIF(current_setting('app.can_reserve', true), '') = 'true'
        OR NULLIF(current_setting('app.can_book', true), '') = 'true'
        OR NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      )
      AND EXISTS (
        SELECT 1
        FROM public."Plot" p
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE p.id = "Reservation"."plotId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "reservation_delete_policy" ON public."Reservation"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ── 3. CONTENT BLOCK (CMS PLANS & EVENTS) ───────────────────────────────────
REVOKE ALL ON TABLE public."ContentBlock" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."ContentBlock" TO app_user;

ALTER TABLE public."ContentBlock" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ContentBlock" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "content_block_select_scope" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_insert_scope" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_update_scope" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_delete_scope" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_select_policy" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_insert_policy" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_update_policy" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_delete_policy" ON public."ContentBlock";

-- Public CMS read (Plans & Events displayed on public homepage/pages)
CREATE POLICY "content_block_select_policy" ON public."ContentBlock"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (true);

CREATE POLICY "content_block_insert_policy" ON public."ContentBlock"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_edit_content') = 'true'
    )
  );

CREATE POLICY "content_block_update_policy" ON public."ContentBlock"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_edit_content') = 'true'
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_edit_content') = 'true'
    )
  );

CREATE POLICY "content_block_delete_policy" ON public."ContentBlock"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_edit_content') = 'true'
    )
  );

-- ── 4. CUSTOMER DOCUMENT ────────────────────────────────────────────────────
ALTER TABLE public."CustomerDocument" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CustomerDocument" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "customer_document_update_policy" ON public."CustomerDocument";
CREATE POLICY "customer_document_update_policy" ON public."CustomerDocument"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "type" = 'applicant_photo'::"DocumentType"
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
          AND (
            ("CustomerDocument"."bookingId" IS NOT NULL AND b.id = "CustomerDocument"."bookingId")
            OR ("CustomerDocument"."bookingId" IS NULL AND b."customerId" = "CustomerDocument"."customerId")
          )
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "type" = 'applicant_photo'::"DocumentType"
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.can_create_customer', true), '') = 'true'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "type" = 'applicant_photo'::"DocumentType"
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
          AND (
            ("CustomerDocument"."bookingId" IS NOT NULL AND b.id = "CustomerDocument"."bookingId")
            OR ("CustomerDocument"."bookingId" IS NULL AND b."customerId" = "CustomerDocument"."customerId")
          )
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "type" = 'applicant_photo'::"DocumentType"
    )
  );

-- ── 5. BOOKING REQUEST ──────────────────────────────────────────────────────
REVOKE ALL ON TABLE public."BookingRequest" FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."BookingRequest" TO app_user;

ALTER TABLE public."BookingRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."BookingRequest" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "booking_request_select_scope" ON public."BookingRequest";
DROP POLICY IF EXISTS "booking_request_insert_scope" ON public."BookingRequest";
DROP POLICY IF EXISTS "booking_request_update_scope" ON public."BookingRequest";
DROP POLICY IF EXISTS "booking_request_delete_scope" ON public."BookingRequest";

CREATE POLICY "booking_request_select_scope" ON public."BookingRequest"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "requestedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      AND (
        NULLIF(current_setting('app.can_view_my_booking_requests', true), '') = 'true'
        OR (NULLIF(current_setting('app.can_book', true), '') = 'true' AND "status" = 'pending')
      )
    )
  );

CREATE POLICY "booking_request_insert_scope" ON public."BookingRequest"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND NULLIF(current_setting('app.can_book', true), '') = 'true'
      AND "requestedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      AND EXISTS (
        SELECT 1 FROM public."BlockAssignment" ba
        WHERE ba."blockId" = "BookingRequest"."blockId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

CREATE POLICY "booking_request_update_scope" ON public."BookingRequest"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "requestedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      AND "status" = 'pending'
    )
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "requestedByAdminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      AND "status" = 'cancelled'
    )
  );

CREATE POLICY "booking_request_delete_scope" ON public."BookingRequest"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ── 6. ADMIN USER, BLOCK ASSIGNMENT & CUSTOMER (system_auth & FORCE RLS) ────
ALTER TABLE public."AdminUser" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AdminUser" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "admin_user_select_scope" ON public."AdminUser";
DROP POLICY IF EXISTS "admin_user_select_policy" ON public."AdminUser";
CREATE POLICY "admin_user_select_policy" ON public."AdminUser"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_auth')
    OR (
      NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND id = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  );

DROP POLICY IF EXISTS "admin_user_update_system_auth_policy" ON public."AdminUser";
CREATE POLICY "admin_user_update_system_auth_policy" ON public."AdminUser"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'system_auth'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'system_auth'
  );

CREATE OR REPLACE FUNCTION public.guard_admin_user_escalation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_role text;
BEGIN
  v_role := NULLIF(current_setting('app.current_role', true), '');

  IF v_role = 'system_auth' THEN
    IF (to_jsonb(NEW) - 'failedLoginAttempts' - 'lockedUntil' - 'lastLogin') IS DISTINCT FROM
       (to_jsonb(OLD) - 'failedLoginAttempts' - 'lockedUntil' - 'lastLogin') THEN
      RAISE EXCEPTION 'Security Violation: system_auth may only update AdminUser login lockout/timestamp fields'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF v_role IS DISTINCT FROM 'super_admin' THEN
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
$function$;

DROP POLICY IF EXISTS "block_assignment_select_policy" ON public."BlockAssignment";
CREATE POLICY "block_assignment_select_policy" ON public."BlockAssignment"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_auth')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND "adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  );

DROP POLICY IF EXISTS "customer_select_scope" ON public."Customer";
CREATE POLICY "customer_select_scope" ON public."Customer"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin', 'system_sweep', 'system_auth')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND id = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
  );

DROP POLICY IF EXISTS "customer_update_system_auth_policy" ON public."Customer";
CREATE POLICY "customer_update_system_auth_policy" ON public."Customer"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'system_auth'
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'system_auth'
  );

CREATE OR REPLACE FUNCTION public.guard_customer_protected_fields()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
    ELSIF v_role = 'system_auth' THEN
      IF (to_jsonb(NEW) - 'failedLoginAttempts' - 'lockedUntil' - 'lastLogin') IS DISTINCT FROM
         (to_jsonb(OLD) - 'failedLoginAttempts' - 'lockedUntil' - 'lastLogin') THEN
        RAISE EXCEPTION 'Security Violation: system_auth may only update Customer login lockout/lastLogin fields'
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
$function$;

-- ── 7. INQUIRY ──────────────────────────────────────────────────────────────
REVOKE ALL ON TABLE public."Inquiry" FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON TABLE public."Inquiry" TO app_user;

ALTER TABLE public."Inquiry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Inquiry" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "inquiry_insert_public" ON public."Inquiry";
DROP POLICY IF EXISTS "inquiry_select_policy" ON public."Inquiry";
DROP POLICY IF EXISTS "inquiry_delete_policy" ON public."Inquiry";

CREATE POLICY "inquiry_insert_public" ON public."Inquiry"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('public_anon', 'super_admin', 'sub_admin', 'customer', 'member')
  );

CREATE POLICY "inquiry_select_policy" ON public."Inquiry"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

CREATE POLICY "inquiry_delete_policy" ON public."Inquiry"
  AS PERMISSIVE FOR DELETE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
  );

-- ── 8. AUDIT ENTRY (Prevent sub_admin actorId / actorRole spoofing) ─────────
DROP POLICY IF EXISTS "audit_entry_insert_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_select_policy" ON public."AuditEntry";

CREATE POLICY "audit_entry_insert_policy" ON public."AuditEntry"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND "actorId" = NULLIF(current_setting('app.current_admin_id', true), '')
      AND "actorRole" = 'sub_admin'
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "actorId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND "actorRole" IN ('customer', 'member')
    )
  );

CREATE POLICY "audit_entry_select_policy" ON public."AuditEntry"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      public."AuditEntry".ctid = '(4294967295,0)'::tid
      AND (
        (
          NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
          AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
          AND "actorId" = NULLIF(current_setting('app.current_admin_id', true), '')
          AND "actorRole" = 'sub_admin'
        )
        OR (
          NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
          AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
          AND "actorId" = NULLIF(current_setting('app.current_customer_id', true), '')
          AND "actorRole" IN ('customer', 'member')
        )
      )
    )
  );

