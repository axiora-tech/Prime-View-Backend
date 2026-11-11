-- ============================================================================
-- MIGRATION: 20261111140000_narrow_receipt_submission_insert_policy
-- PURPOSE:
--   Narrow sub_admin INSERT permission on public."ReceiptSubmission" so only
--   block-assigned sub_admins with can_verify_receipts = 'true' can insert
--   ReceiptSubmission rows (removing can_book / can_create_customer).
-- ============================================================================

DROP POLICY IF EXISTS "receipt_submission_insert_policy" ON public."ReceiptSubmission";

CREATE POLICY "receipt_submission_insert_policy" ON public."ReceiptSubmission"
  AS PERMISSIVE
  FOR INSERT
  TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
      AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
      AND "customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      AND "status" = 'pending'
      AND "verifiedByAdminId" IS NULL
      AND "verifiedAt" IS NULL
      AND "slipNumber" IS NULL
      AND "integrityHash" IS NULL
      AND "hashKeyVersion" IS NULL
      AND "cancelledAt" IS NULL
      AND "cancelledByAdminId" IS NULL
      AND "paymentReversedAt" IS NULL
      AND "paymentReversedByAdminId" IS NULL
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND b."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
      )
    )
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.current_admin_id', true), '') IS NOT NULL
      AND (COALESCE(NULLIF(current_setting('app.current_permissions', true), ''), '{}')::jsonb ->> 'can_verify_receipts') = 'true'
      AND EXISTS (
        SELECT 1
        FROM public."Booking" b
        JOIN public."Plot" p ON p.id = b."plotId"
        JOIN public."BlockAssignment" ba ON ba."blockId" = p."blockId"
        WHERE b.id = public."ReceiptSubmission"."bookingId"
          AND b."customerId" = public."ReceiptSubmission"."customerId"
          AND ba."adminId" = NULLIF(current_setting('app.current_admin_id', true), '')
      )
    )
  );

