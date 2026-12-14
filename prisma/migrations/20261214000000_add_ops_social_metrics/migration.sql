-- CreateTable
CREATE TABLE "OpsSocialMetricDaily" (
    "platform" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "postRef" TEXT,
    "articleId" TEXT,
    "kind" TEXT NOT NULL DEFAULT 'main',
    "postedAt" TIMESTAMP(3),
    "views" INTEGER NOT NULL DEFAULT 0,
    "reach" INTEGER NOT NULL DEFAULT 0,
    "likes" INTEGER NOT NULL DEFAULT 0,
    "replies" INTEGER NOT NULL DEFAULT 0,
    "reposts" INTEGER NOT NULL DEFAULT 0,
    "saves" INTEGER NOT NULL DEFAULT 0,
    "shares" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsSocialMetricDaily_pkey" PRIMARY KEY ("platform","externalId","date")
);

-- CreateTable
CREATE TABLE "OpsAccountDaily" (
    "platform" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "followers" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsAccountDaily_pkey" PRIMARY KEY ("platform","date")
);

-- CreateIndex
CREATE INDEX "OpsSocialMetricDaily_platform_date_idx" ON "OpsSocialMetricDaily"("platform", "date");

-- CreateIndex
CREATE INDEX "OpsSocialMetricDaily_articleId_date_idx" ON "OpsSocialMetricDaily"("articleId", "date");

