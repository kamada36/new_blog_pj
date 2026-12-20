-- AlterTable
ALTER TABLE "OpsSetting" ADD COLUMN     "growthWeeklyCount" INTEGER NOT NULL DEFAULT 3;

-- CreateTable
CREATE TABLE "OpsGrowthPlan" (
    "id" TEXT NOT NULL,
    "articleId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "plan" JSONB NOT NULL,
    "baseline" JSONB,
    "model" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "OpsGrowthPlan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OpsGrowthPlan_status_createdAt_idx" ON "OpsGrowthPlan"("status", "createdAt");

-- CreateIndex
CREATE INDEX "OpsGrowthPlan_articleId_createdAt_idx" ON "OpsGrowthPlan"("articleId", "createdAt");

-- AddForeignKey
ALTER TABLE "OpsGrowthPlan" ADD CONSTRAINT "OpsGrowthPlan_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "Article"("id") ON DELETE CASCADE ON UPDATE CASCADE;
