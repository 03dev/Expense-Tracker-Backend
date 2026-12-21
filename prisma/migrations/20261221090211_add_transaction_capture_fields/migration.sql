/*
  Warnings:

  - A unique constraint covering the columns `[userId,refNumber]` on the table `Transaction` will be added. If there are existing duplicate values, this will fail.

*/
-- CreateEnum
CREATE TYPE "TransactionSource" AS ENUM ('MANUAL', 'NOTIFICATION');

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "accountLast4" TEXT,
ADD COLUMN     "needsReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "refNumber" TEXT,
ADD COLUMN     "source" "TransactionSource" NOT NULL DEFAULT 'MANUAL';

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_userId_refNumber_key" ON "Transaction"("userId", "refNumber");
