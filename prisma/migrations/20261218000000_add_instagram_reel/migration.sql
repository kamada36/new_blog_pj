-- CreateTable
CREATE TABLE "InstagramReel" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "caption" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "scheduledAt" TIMESTAMP(3),
    "creationId" TEXT,
    "mediaId" TEXT,
    "permalink" TEXT,
    "postedAt" TIMESTAMP(3),
    "errorMessage" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "videoStatus" TEXT NOT NULL DEFAULT 'none',
    "sceneKeys" JSONB NOT NULL DEFAULT '[]',
    "sceneHash" TEXT,
    "videoHash" TEXT,
    "videoUrl" TEXT,
    "videoKey" TEXT,
    "coverUrl" TEXT,
    "durationSec" DOUBLE PRECISION,
    "videoError" TEXT,
    "videoStartedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstagramReel_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InstagramReel_postId_key" ON "InstagramReel"("postId");

-- CreateIndex
CREATE INDEX "InstagramReel_status_scheduledAt_idx" ON "InstagramReel"("status", "scheduledAt");

-- AddForeignKey
ALTER TABLE "InstagramReel" ADD CONSTRAINT "InstagramReel_postId_fkey" FOREIGN KEY ("postId") REFERENCES "InstagramPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;
