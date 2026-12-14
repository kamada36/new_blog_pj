-- CreateTable
CREATE TABLE "OpsMetricDaily" (
    "date" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "articleId" TEXT,
    "gscImpressions" INTEGER NOT NULL DEFAULT 0,
    "gscClicks" INTEGER NOT NULL DEFAULT 0,
    "gscPositionSum" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "ga4Views" INTEGER NOT NULL DEFAULT 0,
    "ga4Users" INTEGER NOT NULL DEFAULT 0,
    "ga4Sessions" INTEGER NOT NULL DEFAULT 0,
    "ga4EngagedSec" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsMetricDaily_pkey" PRIMARY KEY ("date","path")
);

-- CreateTable
CREATE TABLE "OpsQueryDaily" (
    "date" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "articleId" TEXT,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsQueryDaily_pkey" PRIMARY KEY ("date","path","query")
);

-- CreateTable
CREATE TABLE "OpsTrafficDaily" (
    "date" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "medium" TEXT NOT NULL,
    "articleId" TEXT,
    "sessions" INTEGER NOT NULL DEFAULT 0,
    "views" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsTrafficDaily_pkey" PRIMARY KEY ("date","path","source","medium")
);

-- CreateTable
CREATE TABLE "OpsRun" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "trigger" TEXT NOT NULL DEFAULT 'schedule',
    "params" JSONB NOT NULL,
    "result" JSONB,
    "errorMessage" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OpsMetricDaily_articleId_date_idx" ON "OpsMetricDaily"("articleId", "date");

-- CreateIndex
CREATE INDEX "OpsMetricDaily_date_idx" ON "OpsMetricDaily"("date");

-- CreateIndex
CREATE INDEX "OpsQueryDaily_articleId_date_idx" ON "OpsQueryDaily"("articleId", "date");

-- CreateIndex
CREATE INDEX "OpsQueryDaily_date_idx" ON "OpsQueryDaily"("date");

-- CreateIndex
CREATE INDEX "OpsTrafficDaily_articleId_date_idx" ON "OpsTrafficDaily"("articleId", "date");

-- CreateIndex
CREATE INDEX "OpsTrafficDaily_date_idx" ON "OpsTrafficDaily"("date");

-- CreateIndex
CREATE INDEX "OpsRun_startedAt_idx" ON "OpsRun"("startedAt");

