-- AlterTable
ALTER TABLE "InstagramSetting" ADD COLUMN     "weeklyAuto" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "weeklyCount" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "weeklyWeeksAhead" INTEGER NOT NULL DEFAULT 2;
