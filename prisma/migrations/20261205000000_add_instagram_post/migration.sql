-- CreateTable
CREATE TABLE "InstagramPost" (
    "id" TEXT NOT NULL,
    "variant" INTEGER NOT NULL,
    "script" JSONB NOT NULL,
    "caption" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "slideUrls" JSONB NOT NULL DEFAULT '[]',
    "slideKeys" JSONB NOT NULL DEFAULT '[]',
    "renderHash" TEXT,
    "scheduledAt" TIMESTAMP(3),
    "creationId" TEXT,
    "mediaId" TEXT,
    "permalink" TEXT,
    "postedAt" TIMESTAMP(3),
    "errorMessage" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "aiModel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "articleId" TEXT NOT NULL,

    CONSTRAINT "InstagramPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstagramSetting" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "weekdays" TEXT NOT NULL DEFAULT '1,3,5',
    "timeFrame" TEXT NOT NULL DEFAULT '19:00-21:00',
    "igUserId" TEXT,
    "igUsername" TEXT,
    "accessToken" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "tokenRefreshedAt" TIMESTAMP(3),
    "aiModel" TEXT,
    "xHandle" TEXT,
    "threadsHandle" TEXT,
    "showSocials" BOOLEAN NOT NULL DEFAULT true,
    "coverFont" TEXT,
    "ctaHeadline" TEXT,
    "ctaPill" TEXT,
    "ctaHost" TEXT,
    "recapTitle" TEXT,
    "recapNote" TEXT,
    "footerText" TEXT,
    "captionGuide" TEXT,

    CONSTRAINT "InstagramSetting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InstagramPost_status_scheduledAt_idx" ON "InstagramPost"("status", "scheduledAt");

-- CreateIndex
CREATE UNIQUE INDEX "InstagramPost_articleId_variant_key" ON "InstagramPost"("articleId", "variant");

-- AddForeignKey
ALTER TABLE "InstagramPost" ADD CONSTRAINT "InstagramPost_articleId_fkey" FOREIGN KEY ("articleId") REFERENCES "Article"("id") ON DELETE CASCADE ON UPDATE CASCADE;
