-- Rollback for 20261111120000_payment_rls_and_scope_hardening
-- Restores pre-migration RLS policies and triggers cleanly without disabling RLS.

-- 1. Block member select policy
DROP POLICY IF EXISTS "block_member_select_policy" ON public."Block";

-- 2. PlotStatusHistory
DROP POLICY IF EXISTS "plot_status_history_select_policy" ON public."PlotStatusHistory";
DROP POLICY IF EXISTS "plot_status_history_insert_policy" ON public."PlotStatusHistory";
CREATE POLICY "plot_status_history_select_policy" ON public."PlotStatusHistory"
  FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') = 'super_admin'
    OR (
      NULLIF(current_setting('app.current_role', true), '') = 'sub_admin'
      AND NULLIF(current_setting('app.can_view_sales_history', true), '') = 'true'
    )
  );
CREATE POLICY "plot_status_history_insert_policy" ON public."PlotStatusHistory"
  FOR INSERT TO app_user
  WITH CHECK (
    NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin', 'system_sweep')
  );

-- 3. AuditEntry
DROP POLICY IF EXISTS "audit_entry_select_policy" ON public."AuditEntry";
DROP POLICY IF EXISTS "audit_entry_insert_policy" ON public."AuditEntry";
CREATE POLICY "audit_entry_select_policy" ON public."AuditEntry"
  FOR SELECT TO app_user
  USING (NULLIF(current_setting('app.current_role', true), '') = 'super_admin');
CREATE POLICY "audit_entry_insert_policy" ON public."AuditEntry"
  FOR INSERT TO app_user
  WITH CHECK (NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin', 'system_sweep'));

-- 4. ReceiptSubmission trigger & policies
DROP TRIGGER IF EXISTS trg_guard_receipt_submission_role ON public."ReceiptSubmission";
DROP FUNCTION IF EXISTS public.guard_receipt_submission_role();
DROP POLICY IF EXISTS "receipt_submission_select_policy" ON public."ReceiptSubmission";
DROP POLICY IF EXISTS "receipt_submission_insert_policy" ON public."ReceiptSubmission";
DROP POLICY IF EXISTS "receipt_submission_update_policy" ON public."ReceiptSubmission";
CREATE POLICY "receipt_submission_select_scope" ON public."ReceiptSubmission"
  FOR SELECT
  USING (
    current_setting('app.current_role', true) = 'super_admin'
    OR current_setting('app.current_role', true) = ''
    OR "customerId" = current_setting('app.current_customer_id', true)
    OR "bookingId" IN (
      SELECT b.id FROM public."Booking" b
      JOIN public."Plot" p ON p.id = b."plotId"
      WHERE p."blockId" IN (
        SELECT "blockId" FROM public."BlockAssignment"
        WHERE "adminId" = current_setting('app.current_admin_id', true)
      )
    )
  );

-- 5. SocietyDocument & CustomerStrike INSERT/UPDATE policies added by this migration
DROP POLICY IF EXISTS "society_document_insert_policy" ON public."SocietyDocument";
DROP POLICY IF EXISTS "society_document_update_policy" ON public."SocietyDocument";
DROP POLICY IF EXISTS "customer_strike_insert_policy" ON public."CustomerStrike";

-- 6. PaymentAllocation
DROP POLICY IF EXISTS "payment_allocation_select_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_insert_policy" ON public."PaymentAllocation";
DROP POLICY IF EXISTS "payment_allocation_delete_policy" ON public."PaymentAllocation";
CREATE POLICY "payment_allocation_admin_select_policy" ON public."PaymentAllocation"
  FOR SELECT TO app_user
  USING (NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin'));
CREATE POLICY "payment_allocation_member_select_policy" ON public."PaymentAllocation"
  FOR SELECT TO app_user
  USING (
    NULLIF(current_setting('app.current_role', true), '') IN ('customer', 'member')
    AND EXISTS (
      SELECT 1 FROM public."ReceiptSubmission" r
      WHERE r.id = public."PaymentAllocation"."receiptId"
        AND r."customerId" = NULLIF(current_setting('app.current_customer_id', true), '')
        AND NULLIF(current_setting('app.current_customer_id', true), '') IS NOT NULL
    )
  );
CREATE POLICY "payment_allocation_admin_mutation_policy" ON public."PaymentAllocation"
  FOR ALL TO app_user
  USING (NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin'))
  WITH CHECK (NULLIF(current_setting('app.current_role', true), '') IN ('super_admin', 'sub_admin'));

-- 7. ManualReceipt
DROP POLICY IF EXISTS "manual_receipt_select_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_insert_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_update_policy" ON public."ManualReceipt";
DROP POLICY IF EXISTS "manual_receipt_delete_policy" ON public."ManualReceipt";
CREATE POLICY "manual_receipt_policy" ON public."ManualReceipt" FOR ALL USING (true) WITH CHECK (true);

-- 8. ReceiptApprovalIdempotency & ReceiptNumberReservation
DROP POLICY IF EXISTS "receipt_idempotency_select_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_insert_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_update_policy" ON public."ReceiptApprovalIdempotency";
DROP POLICY IF EXISTS "receipt_idempotency_delete_policy" ON public."ReceiptApprovalIdempotency";
CREATE POLICY "receipt_idempotency_policy" ON public."ReceiptApprovalIdempotency" FOR ALL USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "receipt_reservation_select_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_insert_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_update_policy" ON public."ReceiptNumberReservation";
DROP POLICY IF EXISTS "receipt_reservation_delete_policy" ON public."ReceiptNumberReservation";
CREATE POLICY "receipt_reservation_policy" ON public."ReceiptNumberReservation" FOR ALL USING (true) WITH CHECK (true);

-- 9. Booking SELECT/INSERT/DELETE rollback to 20261111061000 baseline
DROP POLICY IF EXISTS "booking_select_scope" ON public."Booking";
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

DROP POLICY IF EXISTS "booking_insert_scope" ON public."Booking";
CREATE POLICY "booking_insert_scope" ON public."Booking"
  FOR INSERT
  WITH CHECK (
    (current_setting('app.current_role', true) = 'super_admin'::text)
    OR (current_setting('app.can_book', true) = 'true'::text)
  );

DROP POLICY IF EXISTS "booking_delete_scope" ON public."Booking";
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

-- 10. Restore previous table-level privilege restrictions (20261103030000)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    REVOKE DELETE, TRUNCATE ON TABLE public."Block" FROM app_user;
    GRANT SELECT, INSERT, UPDATE ON TABLE public."Block" TO app_user;

    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE
      public."AuditEntry",
      public."PlotStatusHistory"
    FROM app_user;
    GRANT SELECT, INSERT ON TABLE
      public."AuditEntry",
      public."PlotStatusHistory"
    TO app_user;
  END IF;
END $$;

