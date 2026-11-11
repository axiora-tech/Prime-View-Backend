-- ============================================================================
-- ROLLBACK: 20261111130000_complete_rls_and_cms_restoration
-- Restores prior policy/RLS state for Plot, Reservation, ContentBlock,
-- CustomerDocument, BookingRequest, AdminUser, BlockAssignment, Customer, Inquiry.
-- ============================================================================

-- ── 1. PLOT ─────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "plot_select_policy" ON public."Plot";
DROP POLICY IF EXISTS "plot_insert_policy" ON public."Plot";
DROP POLICY IF EXISTS "plot_update_policy" ON public."Plot";
DROP POLICY IF EXISTS "plot_delete_policy" ON public."Plot";
DROP FUNCTION IF EXISTS public.customer_has_booking_for_plot(text, text);
ALTER TABLE public."Plot" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."Plot" DISABLE ROW LEVEL SECURITY;

-- ── 2. RESERVATION ──────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "reservation_select_policy" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_insert_policy" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_update_policy" ON public."Reservation";
DROP POLICY IF EXISTS "reservation_delete_policy" ON public."Reservation";
ALTER TABLE public."Reservation" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."Reservation" DISABLE ROW LEVEL SECURITY;

-- ── 3. CONTENT BLOCK ────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "content_block_select_policy" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_insert_policy" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_update_policy" ON public."ContentBlock";
DROP POLICY IF EXISTS "content_block_delete_policy" ON public."ContentBlock";
ALTER TABLE public."ContentBlock" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public."ContentBlock" DISABLE ROW LEVEL SECURITY;

CREATE POLICY "content_block_insert_scope" ON public."ContentBlock"
  FOR INSERT
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND (current_setting('app.current_permissions', true))::jsonb ? 'can_edit_content'
    )
  );

CREATE POLICY "content_block_delete_scope" ON public."ContentBlock"
  FOR DELETE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND (current_setting('app.current_permissions', true))::jsonb ? 'can_edit_content'
    )
  );

-- ── 4. CUSTOMER DOCUMENT ────────────────────────────────────────────────────
ALTER TABLE public."CustomerDocument" NO FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "customer_document_update_policy" ON public."CustomerDocument";
CREATE POLICY "customer_document_update_policy" ON public."CustomerDocument"
  AS PERMISSIVE FOR UPDATE TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND "type" = 'applicant_photo'::"DocumentType"
  )
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
    AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    AND "type" = 'applicant_photo'::"DocumentType"
  );

-- ── 5. BOOKING REQUEST ──────────────────────────────────────────────────────
DROP POLICY IF EXISTS "booking_request_select_scope" ON public."BookingRequest";
DROP POLICY IF EXISTS "booking_request_insert_scope" ON public."BookingRequest";
DROP POLICY IF EXISTS "booking_request_update_scope" ON public."BookingRequest";
DROP POLICY IF EXISTS "booking_request_delete_scope" ON public."BookingRequest";
ALTER TABLE public."BookingRequest" NO FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."BookingRequest" TO app_user;

CREATE POLICY "booking_request_select_scope" ON public."BookingRequest"
  FOR SELECT
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND current_setting('app.can_view_my_booking_requests', true) = 'true'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
    )
  );

CREATE POLICY "booking_request_insert_scope" ON public."BookingRequest"
  FOR INSERT
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND current_setting('app.can_book', true) = 'true'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
    )
  );

CREATE POLICY "booking_request_update_scope" ON public."BookingRequest"
  FOR UPDATE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
      AND "status" = 'pending'
    )
  )
  WITH CHECK (
    current_setting('app.current_role', true) = 'super_admin'
    OR (
      current_setting('app.current_role', true) = 'sub_admin'
      AND "requestedByAdminId" = current_setting('app.current_admin_id', true)
      AND "status" = 'cancelled'
    )
  );

CREATE POLICY "booking_request_delete_scope" ON public."BookingRequest"
  FOR DELETE
  USING (
    current_setting('app.current_role', true) = 'super_admin'
  );

-- ── 6. ADMIN USER, BLOCK ASSIGNMENT & CUSTOMER ──────────────────────────────
DROP POLICY IF EXISTS "admin_user_update_system_auth_policy" ON public."AdminUser";
DROP POLICY IF EXISTS "admin_user_select_policy" ON public."AdminUser";
ALTER TABLE public."AdminUser" NO FORCE ROW LEVEL SECURITY;

CREATE POLICY "admin_user_select_scope" ON public."AdminUser"
  FOR SELECT
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR id = current_setting('app.current_admin_id', true)
    OR current_setting('app.current_role', true) = ''
  );

CREATE OR REPLACE FUNCTION public.guard_admin_user_escalation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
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
$function$;

DROP POLICY IF EXISTS "block_assignment_select_policy" ON public."BlockAssignment";
CREATE POLICY "block_assignment_select_policy" ON public."BlockAssignment"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND "adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
    )
  );

DROP POLICY IF EXISTS "customer_update_system_auth_policy" ON public."Customer";
DROP POLICY IF EXISTS "customer_select_scope" ON public."Customer";
CREATE POLICY "customer_select_scope" ON public."Customer"
  AS PERMISSIVE FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin')
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND id = NULLIF(current_setting('app.current_customer_id', true), '')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
    OR NULLIF(current_setting('app.current_role', true), '') = 'system_sweep'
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
DROP POLICY IF EXISTS "inquiry_select_policy" ON public."Inquiry";
DROP POLICY IF EXISTS "inquiry_delete_policy" ON public."Inquiry";
DROP POLICY IF EXISTS "inquiry_insert_public" ON public."Inquiry";
ALTER TABLE public."Inquiry" NO FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."Inquiry" TO app_user;

CREATE POLICY "inquiry_insert_public" ON public."Inquiry"
  FOR INSERT
  WITH CHECK (true);

-- ── 8. AUDIT ENTRY ──────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "audit_entry_insert_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_select_policy" ON public."AuditEntry";

CREATE POLICY "audit_entry_insert_policy" ON public."AuditEntry"
  AS PERMISSIVE FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'system_sweep')
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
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

