-- AlterTable
ALTER TABLE "SnsSetting" ADD COLUMN     "weeklyAuto" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "weeklyPostsPerDay" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "weeklyWeeksAhead" INTEGER NOT NULL DEFAULT 2;
