-- ==============================================================================
-- Migration: 20261027150000_add_manual_receipts
-- Description: Standalone member-independent Manual Receipts with RLS enabled
-- ==============================================================================

-- CreateEnum
CREATE TYPE "ManualReceiptStatus" AS ENUM ('issued', 'cancelled');

-- CreateTable
CREATE TABLE "ManualReceipt" (
    "id" TEXT NOT NULL,
    "slipNumber" TEXT NOT NULL,
    "slipNumberFormatVersion" INTEGER NOT NULL DEFAULT 1,
    "securityHash" TEXT NOT NULL,
    "integrityHash" TEXT NOT NULL,
    "hashKeyVersion" INTEGER NOT NULL DEFAULT 1,
    "verificationToken" TEXT NOT NULL,
    "qrTarget" TEXT NOT NULL,
    "status" "ManualReceiptStatus" NOT NULL DEFAULT 'issued',
    "receiptDate" TIMESTAMP(3) NOT NULL,
    "paymentMode" TEXT NOT NULL,
    "bankName" TEXT,
    "transactionReference" TEXT,
    "depositDate" TIMESTAMP(3),
    "memberName" TEXT NOT NULL,
    "fatherOrHusbandName" TEXT,
    "cnic" TEXT,
    "membershipNumber" TEXT,
    "bookingOrFileNumber" TEXT,
    "plotNumber" TEXT,
    "blockName" TEXT,
    "plotSize" TEXT,
    "plotType" TEXT,
    "paymentCategory" TEXT NOT NULL,
    "otherCategoryLabel" TEXT,
    "membershipPlan" TEXT,
    "onAccountOf" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "amountInWords" TEXT NOT NULL,
    "issuedByAdminId" TEXT NOT NULL,
    "issuedByName" TEXT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "cancelledByAdminId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ManualReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ManualReceipt_slipNumber_key" ON "ManualReceipt"("slipNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ManualReceipt_verificationToken_key" ON "ManualReceipt"("verificationToken");

-- CreateIndex
CREATE INDEX "ManualReceipt_status_createdAt_idx" ON "ManualReceipt"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ManualReceipt_issuedByAdminId_idx" ON "ManualReceipt"("issuedByAdminId");

-- CreateIndex
CREATE INDEX "ManualReceipt_slipNumber_idx" ON "ManualReceipt"("slipNumber");

-- CreateIndex
CREATE INDEX "ManualReceipt_memberName_idx" ON "ManualReceipt"("memberName");

-- CreateIndex
CREATE INDEX "ManualReceipt_cnic_idx" ON "ManualReceipt"("cnic");

-- CreateIndex
CREATE INDEX "ManualReceipt_transactionReference_idx" ON "ManualReceipt"("transactionReference");

-- Enable Row Level Security on ManualReceipt
ALTER TABLE "ManualReceipt" ENABLE ROW LEVEL SECURITY;

-- Grants for runtime roles
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "ManualReceipt" TO app_user;
  END IF;
END
$$;
REVOKE ALL ON TABLE "ManualReceipt" FROM anon, authenticated, PUBLIC;

-- RLS Policy for ManualReceipt
DROP POLICY IF EXISTS manual_receipt_policy ON "ManualReceipt";
CREATE POLICY manual_receipt_policy ON "ManualReceipt"
  TO app_user
  FOR ALL
  USING (true)
  WITH CHECK (true);

