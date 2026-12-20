-- AlterTable
ALTER TABLE "InstagramReel" ADD COLUMN     "auto" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "InstagramSetting" ADD COLUMN     "reelAuto" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reelDelayHours" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "reelShareToFeed" BOOLEAN NOT NULL DEFAULT true;
