-- ------------------------------------------------------------------------------
-- MIGRATION: 20261111083500_add_payment_record_paid_date_and_transaction_ref
-- DESCRIPTION: Reconcile pre-existing schema drift from commit 08fa955 where
--              PaymentRecord.paidDate and PaymentRecord.transactionRef were
--              added to prisma/schema.prisma without a SQL migration.
-- ------------------------------------------------------------------------------

ALTER TABLE public."PaymentRecord"
  ADD COLUMN IF NOT EXISTS "paidDate" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "transactionRef" TEXT;

