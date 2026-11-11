-- ------------------------------------------------------------------------------
-- ROLLBACK: 20261111083500_add_payment_record_paid_date_and_transaction_ref
-- ------------------------------------------------------------------------------

ALTER TABLE public."PaymentRecord"
  DROP COLUMN IF EXISTS "paidDate",
  DROP COLUMN IF EXISTS "transactionRef";

