-- ------------------------------------------------------------------------------
-- ROLLBACK: 20261111033500_customer_document_member_photo_rls
-- ------------------------------------------------------------------------------

DROP POLICY IF EXISTS "customer_document_member_insert_policy" ON public."CustomerDocument";
DROP POLICY IF EXISTS "customer_document_update_policy" ON public."CustomerDocument";

