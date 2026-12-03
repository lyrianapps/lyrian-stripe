-- AlterTable
ALTER TABLE "BillingSession" ADD COLUMN     "checkoutSessionId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "BillingSession_checkoutSessionId_key" ON "BillingSession"("checkoutSessionId");
