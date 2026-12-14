-- AlterTable
ALTER TABLE "OpsSetting" ADD COLUMN     "optimizeMode" TEXT NOT NULL DEFAULT 'shadow',
ADD COLUMN     "shadowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "weeklyCap" INTEGER NOT NULL DEFAULT 3;

-- CreateTable
CREATE TABLE "OpsProposal" (
    "id" TEXT NOT NULL,
    "articleId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'meta',
    "status" TEXT NOT NULL,
    "beforeMetaTitle" TEXT NOT NULL DEFAULT '',
    "beforeMetaDescription" TEXT NOT NULL DEFAULT '',
    "afterMetaTitle" TEXT NOT NULL DEFAULT '',
    "afterMetaDescription" TEXT NOT NULL DEFAULT '',
    "changesTitle" BOOLEAN NOT NULL DEFAULT false,
    "changesDescription" BOOLEAN NOT NULL DEFAULT false,
    "reason" JSONB,
    "model" TEXT NOT NULL DEFAULT '',
    "baseline" JSONB,
    "evaluation" JSONB,
    "evaluateAfter" TEXT,
    "extensions" INTEGER NOT NULL DEFAULT 0,
    "appliedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),
    "evaluatedAt" TIMESTAMP(3),
    "revertedAt" TIMESTAMP(3),

    CONSTRAINT "OpsProposal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OpsProposal_status_createdAt_idx" ON "OpsProposal"("status", "createdAt");

-- CreateIndex
CREATE INDEX "OpsProposal_articleId_createdAt_idx" ON "OpsProposal"("articleId", "createdAt");

-- AddForeignKey
ALTER TABLE "OpsProposal" ADD CONSTRAINT "OpsProposal_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "Article"("id") ON DELETE CASCADE ON UPDATE CASCADE;

