-- ------------------------------------------------------------------------------
-- ROLLBACK: 20261111044000_customer_cascade_and_merge_delete_rls_policy
-- NOTE: Does not disable RLS on Customer, AdminUser, ReceiptSubmission,
--       SocietyDocument, or CustomerStrike because RLS was already enabled on
--       production prior to this migration, and does not drop pre-existing
--       baseline policies.
-- ------------------------------------------------------------------------------

DROP POLICY IF EXISTS customer_delete_policy ON public."Customer";
DROP FUNCTION IF EXISTS public.customer_has_any_booking(TEXT);
DROP POLICY IF EXISTS receipt_submission_delete_policy ON public."ReceiptSubmission";
DROP POLICY IF EXISTS society_document_select_policy ON public."SocietyDocument";
DROP POLICY IF EXISTS society_document_delete_policy ON public."SocietyDocument";
DROP POLICY IF EXISTS customer_strike_select_policy ON public."CustomerStrike";
DROP POLICY IF EXISTS customer_strike_delete_policy ON public."CustomerStrike";
