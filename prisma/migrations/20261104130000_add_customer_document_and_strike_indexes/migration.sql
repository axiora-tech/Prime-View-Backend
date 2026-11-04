-- CreateIndex
CREATE INDEX "CustomerStrike_customerId_assignedAt_idx" ON "CustomerStrike"("customerId", "assignedAt" DESC);

-- CreateIndex
CREATE INDEX "CustomerDocument_customerId_idx" ON "CustomerDocument"("customerId");

